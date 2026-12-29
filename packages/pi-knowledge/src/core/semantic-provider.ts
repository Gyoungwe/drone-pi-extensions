/**
 * Bounded semantic embedding client. The host owns credentials, consent and
 * runtime scheduling; semantic-settings owns config validation, this module the response shape.
 */
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
	buildPinnedLookup,
	type DnsLookupFn,
	endpointHostScope,
	normalizeHostname,
	type PinnedAddress,
	resolvePinnedAddress,
} from "@gyoungwe/node-runtime/url-guard";
import { type SemanticConfig, validateSemanticConfig } from "./semantic-settings.js";

const MAX_BATCH = 32;
const MAX_CHARS = 120_000;
const MAX_RESPONSE = 8 * 1024 * 1024;
const MAX_VECTOR_COMPONENT = 1_000_000;
const MAX_VECTOR_NORM = 1_000_000_000;

export type LocalEmbeddingRole = "query" | "passage";

export type LocalEmbeddingExecutor = (
	texts: string[],
	options: { model: string; role: LocalEmbeddingRole; signal?: AbortSignal },
) => Promise<{ vectors: number[][]; dimension?: number; model?: string }>;

/** Versioned `pi.events` channel used to query a host-managed local embedding executor. */
export const LOCAL_EMBED_EVENT_TOPIC = "pi-knowledge:local-embed/v1" as const;

/** Query the host's local embedder over `pi.events`; returns `null` when standalone or unavailable. */
export function resolveHostLocalEmbedder(
	events?: { emit(channel: string, data: unknown): void } | null,
): LocalEmbeddingExecutor | null {
	if (!events || typeof events.emit !== "function") return null;
	const req: { v: 1; embedder?: unknown } = { v: 1 };
	try {
		events.emit(LOCAL_EMBED_EVENT_TOPIC, req);
	} catch {
		return null;
	}
	return typeof req.embedder === "function" ? (req.embedder as LocalEmbeddingExecutor) : null;
}

function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		void operation.catch(() => undefined);
		return Promise.reject(abortError(signal));
	}
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	void operation.catch(() => undefined);
	return Promise.race([operation, aborted]).finally(() => {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	});
}

export interface EmbedTextsOptions {
	signal?: AbortSignal;
	lookup?: DnsLookupFn;
	role?: LocalEmbeddingRole;
	localEmbedder?: LocalEmbeddingExecutor | null;
}

function endpoint(config: { provider: string; baseUrl: string }) {
	const suffix = config.provider === "ollama" ? ["api/embed", "api"] : ["v1/embeddings", "v1"];
	const base = config.baseUrl.replace(/\/+$/, "");
	if (base.endsWith(`/${suffix[0]}`)) return base;
	if (base.endsWith(`/${suffix[1]}`)) return `${base}/${suffix[0].split("/").at(-1)}`;
	return `${base}/${suffix[0]}`;
}

async function readBounded(response: Response) {
	const length = Number(response.headers.get("content-length"));
	if (Number.isFinite(length) && length > MAX_RESPONSE)
		throw new Error("Semantic provider response is too large");
	const reader = response.body?.getReader();
	if (!reader) {
		const text = await response.text();
		if (Buffer.byteLength(text) > MAX_RESPONSE) throw new Error("Semantic provider response is too large");
		return text;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_RESPONSE) {
			await reader.cancel();
			throw new Error("Semantic provider response is too large");
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function vectors(value: unknown, expected: number) {
	if (!Array.isArray(value) || value.length !== expected)
		throw new Error("Semantic provider returned an invalid vector count");
	let dimension = 0;
	const out = value.map((item) => {
		if (!Array.isArray(item) || !item.length || item.length > 16_384)
			throw new Error("Semantic provider returned an invalid vector");
		if (!dimension) dimension = item.length;
		if (item.length !== dimension)
			throw new Error("Semantic provider returned inconsistent vector dimensions");
		const vector = item.map((n) => n);
		if (
			vector.some((n) => typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > MAX_VECTOR_COMPONENT)
		)
			throw new Error("Semantic provider returned NaN or infinite vector values");
		let sum = 0;
		for (const n of vector) {
			sum += n * n;
			if (!Number.isFinite(sum) || sum > MAX_VECTOR_NORM ** 2)
				throw new Error("Semantic provider returned an oversized vector norm");
		}
		if (!(sum > 0)) throw new Error("Semantic provider returned a zero-norm vector");
		return vector;
	});
	return { vectors: out, dimension };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function readPinnedResponse(
	res: import("node:http").IncomingMessage,
	done: (value?: { status: number; ok: boolean; raw: string }, error?: Error) => void,
): void {
	const status = res.statusCode ?? 0;
	if (REDIRECT_STATUSES.has(status)) {
		res.destroy();
		done(undefined, new Error("Semantic provider redirects are not allowed"));
		return;
	}
	const declared = Number(res.headers["content-length"] ?? "0");
	if (Number.isFinite(declared) && declared > MAX_RESPONSE) {
		res.destroy();
		done(undefined, new Error("Semantic provider response is too large"));
		return;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	res.on("data", (chunk: Buffer | string) => {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		total += buf.byteLength;
		if (total > MAX_RESPONSE) {
			res.destroy();
			done(undefined, new Error("Semantic provider response is too large"));
			return;
		}
		chunks.push(buf);
	});
	res.on("end", () =>
		done({ status, ok: status >= 200 && status < 300, raw: Buffer.concat(chunks, total).toString("utf8") }),
	);
	res.on("close", () => {
		if (!res.complete) done(undefined, new Error("Semantic provider response closed prematurely"));
	});
	res.on("error", (err) => done(undefined, err instanceof Error ? err : new Error(String(err))));
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Semantic provider request aborted");
}

function postPinnedHttps(
	url: URL,
	pinned: PinnedAddress,
	headers: Record<string, string>,
	body: string,
	signal: AbortSignal,
): Promise<{ status: number; ok: boolean; raw: string }> {
	if (url.protocol !== "https:") {
		return Promise.reject(new Error(`Remote semantic providers require HTTPS (got ${url.protocol})`));
	}
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise((resolve, reject) => {
		const host = normalizeHostname(url.hostname);
		let settled = false;
		let activeRes: import("node:http").IncomingMessage | undefined;
		const done = (value?: { status: number; ok: boolean; raw: string }, error?: Error) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else if (value) resolve(value);
		};
		const req = httpsRequest(
			{
				hostname: host,
				port: url.port ? Number(url.port) : 443,
				path: `${url.pathname}${url.search}`,
				method: "POST",
				agent: false,
				rejectUnauthorized: true,
				headers: { ...headers, host: url.host, "content-length": String(Buffer.byteLength(body)) },
				servername: isIP(host) === 0 ? host : undefined,
				lookup: buildPinnedLookup(pinned),
			},
			(res) => {
				activeRes = res;
				readPinnedResponse(res, done);
			},
		);
		const onAbort = () => {
			const err = abortError(signal);
			req.destroy(err);
			activeRes?.destroy(err);
			done(undefined, err);
		};
		req.on("error", (err) => done(undefined, err instanceof Error ? err : new Error(String(err))));
		signal.addEventListener("abort", onAbort, { once: true });
		req.end(body);
	});
}

async function sendEmbeddingRequest(
	config: SemanticConfig,
	headers: Record<string, string>,
	serializedBody: string,
	signal: AbortSignal,
	lookup?: DnsLookupFn,
): Promise<{ status: number; ok: boolean; raw: string }> {
	const targetUrl = new URL(endpoint(config));
	if (endpointHostScope(config.baseUrl) === "remote") {
		if (signal.aborted) throw abortError(signal);
		const pinned = await resolvePinnedAddress(targetUrl.hostname, lookup);
		return postPinnedHttps(targetUrl, pinned, headers, serializedBody, signal);
	}
	const response = await fetch(targetUrl, {
		method: "POST",
		headers,
		body: serializedBody,
		redirect: "error",
		signal,
	});
	try {
		return { status: response.status, ok: response.ok, raw: await readBounded(response) };
	} catch (error) {
		try {
			await response.body?.cancel();
		} catch {}
		throw error;
	}
}

function parseEmbeddingPayload(
	config: SemanticConfig,
	payload: { embeddings?: unknown; data?: Array<{ index?: unknown; embedding?: unknown }> } | null,
	expectedCount: number,
): unknown {
	if (config.provider === "ollama") return payload?.embeddings;
	if (!Array.isArray(payload?.data) || payload.data.length !== expectedCount) return null;
	return [...payload.data]
		.sort((a, b) => (Number(a?.index) || 0) - (Number(b?.index) || 0))
		.map((item, index) => {
			if (!Number.isInteger(item?.index) || item.index !== index || !Object.hasOwn(item, "embedding"))
				throw new Error("Semantic provider returned invalid embedding indexes");
			return item.embedding;
		});
}

async function embedViaHttp(
	config: SemanticConfig,
	texts: string[],
	role: LocalEmbeddingRole,
	signal: AbortSignal,
	lookup?: DnsLookupFn,
) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json",
	};
	if (config.credentialEnv) {
		const token = process.env[config.credentialEnv];
		if (!token) throw new Error(`Credential environment variable ${config.credentialEnv} is not set`);
		headers.authorization = `Bearer ${token}`;
	}
	const body =
		config.provider === "ollama"
			? { model: config.model, input: texts, truncate: false }
			: config.provider === "local"
				? { model: config.model, input: texts, encoding_format: "float", role }
				: { model: config.model, input: texts, encoding_format: "float" };
	const { status, ok, raw } = await sendEmbeddingRequest(
		config,
		headers,
		JSON.stringify(body),
		signal,
		lookup,
	);
	let payload: any;
	try {
		payload = JSON.parse(raw);
	} catch {
		throw new Error(`Semantic provider returned HTTP ${status}`);
	}
	if (!ok) throw new Error(`Semantic provider returned HTTP ${status}`);
	if (config.provider !== "local" && payload?.model !== undefined && payload.model !== config.model)
		throw new Error("Semantic provider returned an unexpected model");
	const validated = vectors(parseEmbeddingPayload(config, payload, texts.length), texts.length);
	if (
		config.provider === "local" &&
		config.dimension !== undefined &&
		validated.dimension !== config.dimension
	) {
		throw new Error(
			`Local semantic provider returned dimension ${validated.dimension}, expected ${config.dimension}`,
		);
	}
	return { ...validated, provider: config.provider, model: payload?.model || config.model };
}

export async function embedTexts(
	rawConfig: Partial<SemanticConfig>,
	texts: string[],
	{ signal, lookup, role = "passage", localEmbedder }: EmbedTextsOptions = {},
) {
	const config = validateSemanticConfig(rawConfig);
	if (!config.enabled) throw new Error("Semantic embeddings are disabled");
	if (
		!Array.isArray(texts) ||
		!texts.length ||
		texts.length > MAX_BATCH ||
		texts.some((text) => typeof text !== "string" || !text.length || text.length > 16_000) ||
		texts.join("\n").length > MAX_CHARS
	)
		throw new Error("Semantic embedding batch is outside bounded limits");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("Semantic provider timeout")), config.timeoutMs);
	const onAbort = () => controller.abort(signal?.reason);
	if (signal) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	try {
		if (config.provider === "local" && localEmbedder) {
			if (controller.signal.aborted) throw abortError(controller.signal);
			const res = await raceWithAbort(
				Promise.resolve(
					localEmbedder(texts, {
						model: config.model,
						role,
						signal: controller.signal,
					}),
				),
				controller.signal,
			);
			const validated = vectors(res?.vectors, texts.length);
			if (config.dimension !== undefined && validated.dimension !== config.dimension) {
				throw new Error(
					`Local semantic provider returned dimension ${validated.dimension}, expected ${config.dimension}`,
				);
			}
			return { ...validated, provider: config.provider, model: res?.model || config.model };
		}
		if (config.provider === "local" && !config.baseUrl) {
			throw new Error(
				"Local semantic embedding provider is not configured with a host localEmbedder or loopback baseUrl",
			);
		}
		return await embedViaHttp(config, texts, role, controller.signal, lookup);
	} finally {
		clearTimeout(timer);
		if (signal) signal.removeEventListener("abort", onAbort);
	}
}
