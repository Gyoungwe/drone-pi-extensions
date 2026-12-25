import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { initializeIndexSchema } from "../src/core/index-runtime-schema.js";
import { embedTexts } from "../src/core/semantic-provider.js";
import {
	markSemanticRebuildState,
	readActiveSemanticConfig,
	readSemanticRebuildState,
	syncSemanticRebuildState,
} from "../src/core/semantic-rebuild-state.js";
import {
	LOCAL_SEMANTIC_DEFAULT_DIMENSION,
	LOCAL_SEMANTIC_DEFAULT_MODEL,
	validateSemanticConfig,
} from "../src/core/semantic-settings.js";
import { fingerprintFor } from "../src/core/service-evidence.js";
import { encodeVector, vectorNorm } from "../src/core/vector-codec.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function unitVec(dim: number, hotIndex: number): number[] {
	const vec = new Array<number>(dim).fill(0);
	vec[hotIndex % dim] = 1;
	return vec;
}

async function withLoopbackEmbedServer(fn: (baseUrl: string, getRole: () => string) => Promise<void>) {
	let receivedRole = "";
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model: string;
			input: string[];
			role?: string;
		};
		receivedRole = body.role ?? "";
		res.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify({
				object: "list",
				model: "multilingual-e5-small",
				data: body.input.map((_, index) => ({ index, embedding: unitVec(384, index) })),
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	try {
		await fn(`http://127.0.0.1:${port}/v1`, () => receivedRole);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

describe("zero-config local (__local__) settings", () => {
	it("validates zero-config local settings and preserves ollama/openai-compatible/none behavior", () => {
		expect(validateSemanticConfig({ provider: "local" })).toMatchObject({
			enabled: true,
			provider: "local",
			baseUrl: "",
			model: LOCAL_SEMANTIC_DEFAULT_MODEL,
			dimension: LOCAL_SEMANTIC_DEFAULT_DIMENSION,
			remoteConsent: false,
		});
		expect(validateSemanticConfig({ model: "__local__" })).toMatchObject({
			enabled: true,
			provider: "local",
			model: "__local__",
			dimension: 384,
		});
		expect(validateSemanticConfig({ model: "local:multilingual-e5-small" })).toMatchObject({
			enabled: true,
			provider: "local",
			model: "local:multilingual-e5-small",
			dimension: 384,
		});
		expect(() =>
			validateSemanticConfig({ provider: "local", baseUrl: "https://api.example.com/v1" }),
		).toThrow(/loopback/i);
		expect(() =>
			validateSemanticConfig({ provider: "local", baseUrl: "http://192.168.1.10:8080/v1" }),
		).toThrow(/loopback/i);
		expect(() => validateSemanticConfig({ provider: "local", baseUrl: "http://10.0.0.5:8080/v1" })).toThrow(
			/loopback/i,
		);
		expect(() => validateSemanticConfig({ provider: "local", remoteConsent: true })).toThrow(
			/remoteConsent/i,
		);
		expect(validateSemanticConfig({})).toMatchObject({ enabled: false, provider: "none" });
		expect(
			validateSemanticConfig({
				provider: "ollama",
				baseUrl: "http://127.0.0.1:11434",
				model: "nomic-embed-text",
			}),
		).toMatchObject({ enabled: true, provider: "ollama" });
	});
});

describe("zero-config local (__local__) embedding execution", () => {
	it("embeds through host-injected localEmbedder with query/passage role and validates dimension", async () => {
		const seenRoles: string[] = [];
		const result = await embedTexts({ provider: "local" }, ["血管瘤消退机制"], {
			role: "query",
			localEmbedder: async (texts, opts) => {
				seenRoles.push(opts.role);
				return { model: "multilingual-e5-small", dimension: 384, vectors: texts.map(() => unitVec(384, 7)) };
			},
		});
		expect(seenRoles).toEqual(["query"]);
		expect(result.provider).toBe("local");
		expect(result.dimension).toBe(384);
		await expect(
			embedTexts({ provider: "local", dimension: 384 }, ["bad"], {
				localEmbedder: async () => ({ vectors: [[1, 0, 0]] }),
			}),
		).rejects.toThrow(/dimension 3, expected 384/i);
		await expect(embedTexts({ provider: "local" }, ["unconfigured"])).rejects.toThrow(
			/host localEmbedder or loopback baseUrl/i,
		);
	});

	it("embeds through local loopback /v1/embeddings when baseUrl is configured", async () => {
		await withLoopbackEmbedServer(async (baseUrl, getRole) => {
			const res = await embedTexts(
				{ provider: "local", baseUrl, model: "__local__" },
				["IH involution pathways"],
				{ role: "passage" },
			);
			expect(getRole()).toBe("passage");
			expect(res.dimension).toBe(384);
			expect(res.vectors[0][0]).toBe(1);
		});
	});
});

function seed384Index(dbPath: string, fp384: string): void {
	const db = new DatabaseSync(dbPath);
	initializeIndexSchema(db);
	const v384 = unitVec(384, 3);
	db.prepare(
		"INSERT INTO semantic_chunks(path,chunk_index,hash,fingerprint,mtime,vector,dimension,norm) VALUES(?,?,?,?,?,?,?,?)",
	).run("Library/IH.md", 0, "h1", fp384, "1700000000000:100", encodeVector(v384), 384, vectorNorm(v384));
	markSemanticRebuildState(db, {
		state: "ready",
		fingerprint: fp384,
		provider: "local",
		model: "__local__",
		dimension: 384,
	});
	expect(readActiveSemanticConfig(db)?.fingerprint).toBe(fp384);
	db.close();
}

describe("dimension/model fingerprint isolation & persistent rebuild state", () => {
	it("persists pending/error rebuild state across restarts without wiping old vectors", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-knowledge-rebuild-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "index.sqlite");
		const fp384 = fingerprintFor({
			version: 1,
			revision: 1,
			updatedAt: new Date(0).toISOString(),
			...validateSemanticConfig({ provider: "local", model: "__local__", dimension: 384 }),
		});
		const fp512 = fingerprintFor({
			version: 1,
			revision: 2,
			updatedAt: new Date(0).toISOString(),
			...validateSemanticConfig({ provider: "local", model: "bge-small-zh-v1.5", dimension: 512 }),
		});
		expect(fp384).not.toBe(fp512);
		seed384Index(dbPath, fp384);

		const db1 = new DatabaseSync(dbPath);
		expect(
			syncSemanticRebuildState(db1, {
				fingerprint: fp512,
				provider: "local",
				model: "bge-small-zh-v1.5",
				dimension: 512,
			}),
		).toMatchObject({
			state: "pending",
			previousFingerprint: fp384,
			targetFingerprint: fp512,
			dimension: 512,
		});
		db1.close();

		const db2 = new DatabaseSync(dbPath);
		initializeIndexSchema(db2);
		expect(readSemanticRebuildState(db2)).toMatchObject({
			state: "pending",
			previousFingerprint: fp384,
			targetFingerprint: fp512,
		});
		markSemanticRebuildState(db2, {
			state: "error",
			fingerprint: fp512,
			provider: "local",
			model: "bge-small-zh-v1.5",
			dimension: 512,
			error: "Model download failed: network unreachable",
		});
		expect(readSemanticRebuildState(db2)).toMatchObject({
			state: "error",
			error: "Model download failed: network unreachable",
		});
		const oldCount = (
			db2.prepare("SELECT count(*) AS c FROM semantic_chunks WHERE fingerprint=?").get(fp384) as { c: number }
		).c;
		expect(oldCount).toBe(1);
		db2.close();
	});
});
