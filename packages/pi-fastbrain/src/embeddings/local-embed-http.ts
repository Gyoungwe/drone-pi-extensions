import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	applyEmbeddingRolePrefix,
	type LocalEmbeddingRole,
	type LocalEmbedModelManifest,
} from "./local-embed-manifest.js";

export function resolveEmbedWorkerScriptPath(opts?: {
	readonly workerScriptPath?: string;
	readonly slotDir?: string;
	readonly resourcesPath?: string;
}): string {
	if (opts?.workerScriptPath) return resolve(opts.workerScriptPath);
	const slotScript = opts?.slotDir ? resolve(opts.slotDir, "embed-worker", "local-embed-worker.mjs") : "";
	if (slotScript && existsSync(slotScript)) return slotScript;
	const packaged = opts?.resourcesPath
		? resolve(opts.resourcesPath, "embed-worker", "local-embed-worker.mjs")
		: "";
	if (packaged && existsSync(packaged)) return packaged;
	const dir = dirname(fileURLToPath(import.meta.url));
	return resolve(
		dir,
		basename(dir) === "dist" ? ".." : "../..",
		"resources/embed-worker/local-embed-worker.mjs",
	);
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const errMsg = (e: unknown, fb: string) => (e instanceof Error ? e.message : fb);

function bearerMatches(auth: string | undefined, expected: string): boolean {
	const match = auth ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
	if (!match?.[1]) return false;
	const actual = Buffer.from(match[1], "utf8");
	const target = Buffer.from(expected, "utf8");
	return actual.byteLength === target.byteLength && timingSafeEqual(actual, target);
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
	res
		.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
		.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.byteLength;
		if (total > maxBytes) {
			req.destroy();
			throw new Error("Request body too large");
		}
		chunks.push(buf);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function parseEmbedInput(raw: unknown): string[] | null {
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw) && raw.length > 0 && raw.every((item) => typeof item === "string")) {
		return raw as string[];
	}
	return null;
}

export interface LoopbackEmbedHttpHost {
	readonly token: string;
	readonly getManifest: () => LocalEmbedModelManifest;
	readonly getMaxBodyBytes: () => number;
	readonly embed: (texts: readonly string[]) => Promise<{ vectors: number[][]; dimension: number }>;
}

/** Starts a loopback-only `127.0.0.1` OpenAI-compatible `/v1/embeddings` server with Bearer auth. */
export function startLoopbackEmbedServer(
	host: LoopbackEmbedHttpHost,
): Promise<{ readonly server: Server; readonly port: number }> {
	return new Promise((ok, fail) => {
		const server = createServer((req, res) => void handleEmbedHttp(host, req, res));
		server.once("error", fail);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr && typeof addr !== "string") return ok({ server, port: addr.port });
			server.close();
			fail(new Error("Bind failed"));
		});
	});
}

async function handleEmbedHttp(
	host: LoopbackEmbedHttpHost,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) {
		return writeJson(res, 403, { error: { message: "Forbidden" } });
	}
	if (!bearerMatches(req.headers.authorization, host.token)) {
		return writeJson(res, 401, { error: { message: "Unauthorized" } });
	}
	const pathname = (req.url ?? "/").split("?")[0] ?? "/";
	const manifest = host.getManifest();
	if (req.method === "GET" && pathname === "/v1/models") {
		return writeJson(res, 200, {
			object: "list",
			data: [{ id: manifest.modelId, object: "model", owned_by: "drone-local-embed" }],
		});
	}
	if (req.method !== "POST" || pathname !== "/v1/embeddings") {
		return writeJson(res, 404, { error: { message: "Not found" } });
	}
	try {
		const parsed = await readJsonBody(req, host.getMaxBodyBytes());
		if (!isRecord(parsed)) return writeJson(res, 400, { error: { message: "Expected JSON object" } });
		const inputs = parseEmbedInput(parsed.input);
		if (!inputs) return writeJson(res, 400, { error: { message: "Expected non-empty string input" } });
		const role: LocalEmbeddingRole = parsed.role === "query" ? "query" : "passage";
		const prefixed = inputs.map((text) => applyEmbeddingRolePrefix(text, role, manifest));
		const { vectors } = await host.embed(prefixed);
		const model = typeof parsed.model === "string" && parsed.model.trim() ? parsed.model : manifest.modelId;
		writeJson(res, 200, {
			object: "list",
			model,
			data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
			usage: { prompt_tokens: 0, total_tokens: 0 },
		});
	} catch (err) {
		const msg = errMsg(err, "Local embedding inference failed");
		const code =
			err instanceof SyntaxError
				? 400
				: msg.includes("too large")
					? 413
					: msg.includes("timed out")
						? 504
						: 500;
		writeJson(res, code, { error: { message: msg } });
	}
}
