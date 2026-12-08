import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	MAX_KNOWLEDGE_CHUNKS,
	splitKnowledgeChunks,
	splitKnowledgeChunksWithMeta,
} from "../src/core/search-policy.js";
import { embedTexts } from "../src/core/semantic-provider.js";
import { createSemanticScanState, scanSemanticBatch } from "../src/core/semantic-scan.js";
import { validateSemanticConfig } from "../src/core/semantic-settings.js";
import { createKnowledgeWorkerTransportFactory } from "../src/core/worker-transport.js";

afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env.TEST_SEMANTIC_KEY;
});

describe("pi-knowledge semantic endpoint security", () => {
	it("allows LAN HTTP endpoints while enforcing HTTPS + consent + credential for remote endpoints", () => {
		for (const baseUrl of ["http://192.168.1.10:11434", "http://10.0.0.5:8000", "http://172.16.0.2:11434"]) {
			expect(
				validateSemanticConfig({ provider: "ollama", baseUrl, model: "nomic-embed-text" }),
			).toMatchObject({
				enabled: true,
				provider: "ollama",
				baseUrl,
			});
		}
		expect(() =>
			validateSemanticConfig({
				provider: "openai-compatible",
				baseUrl: "http://api.example.test",
				model: "text-embedding-3-small",
				remoteConsent: true,
				credentialEnv: "TEST_SEMANTIC_KEY",
			}),
		).toThrow("HTTPS");
		expect(() =>
			validateSemanticConfig({
				provider: "openai-compatible",
				baseUrl: "https://api.example.test",
				model: "text-embedding-3-small",
				credentialEnv: "TEST_SEMANTIC_KEY",
			}),
		).toThrow("remoteConsent");
		expect(() =>
			validateSemanticConfig({
				provider: "openai-compatible",
				baseUrl: "https://api.example.test",
				model: "text-embedding-3-small",
				remoteConsent: true,
			}),
		).toThrow("credential");
	});

	it("blocks remote HTTPS endpoints that DNS-rebind to loopback or metadata IPs", async () => {
		process.env.TEST_SEMANTIC_KEY = "secret-token";
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);

		for (const reboundIp of [
			"127.0.0.1",
			"169.254.169.254",
			"10.0.0.1",
			"::1",
			"::ffff:127.0.0.1",
			"::ffff:169.254.169.254",
			"fe80::1",
			"fc00::1",
		]) {
			await expect(
				embedTexts(
					{
						provider: "openai-compatible",
						baseUrl: "https://rebind.example.test",
						model: "m",
						remoteConsent: true,
						credentialEnv: "TEST_SEMANTIC_KEY",
					},
					["hello"],
					{
						lookup: async () => [{ address: reboundIp, family: reboundIp.includes(":") ? 6 : 4 }],
					},
				),
			).rejects.toThrow(/private|reserved|loopback|metadata/i);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

it("rejects cleanly without unhandled request error when AbortSignal is already aborted", async () => {
	process.env.TEST_SEMANTIC_KEY = "secret-token";
	const controller = new AbortController();
	controller.abort(new Error("caller-aborted"));
	const lookupSpy = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
	await expect(
		embedTexts(
			{
				provider: "openai-compatible",
				baseUrl: "https://api.example.test",
				model: "m",
				remoteConsent: true,
				credentialEnv: "TEST_SEMANTIC_KEY",
			},
			["hello"],
			{ signal: controller.signal, lookup: lookupSpy },
		),
	).rejects.toThrow(/caller-aborted/i);
	expect(lookupSpy).not.toHaveBeenCalled();
});

describe("pi-knowledge truncation metadata and worker-transport close", () => {
	it("exposes truncation metadata for documents exceeding 64 chunks in search-policy and semantic-scan", async () => {
		expect(MAX_KNOWLEDGE_CHUNKS).toBe(64);
		const longBody = "a".repeat(65 * 10);
		expect(splitKnowledgeChunks(longBody, 10)).toHaveLength(64);
		const meta = splitKnowledgeChunksWithMeta(longBody, 10);
		expect(meta.chunks).toHaveLength(64);
		expect(meta.truncated).toBe(true);
		expect(meta.totalChunks).toBe(65);
		expect(meta.droppedChars).toBe(10);

		const shortMeta = splitKnowledgeChunksWithMeta("short", 10);
		expect(shortMeta.truncated).toBe(false);
		expect(shortMeta.droppedChars).toBe(0);

		const state = createSemanticScanState();
		const fakeDb = {
			prepare: () => ({
				all: (_fp: unknown, _scope: unknown, afterPath: unknown) =>
					afterPath === ""
						? [
								{
									path: "Notes/long.md",
									title: "Long",
									hash: "h1",
									signature: "s1",
									bodyLength: longBody.length,
									stored: 0,
								},
							]
						: [],
				get: () => ({ count: 0 }),
			}),
		};
		const batch = await scanSemanticBatch(
			state,
			fakeDb,
			{ fingerprint: "fp", project: undefined, scope: "", revision: 1, limit: 100, chunkChars: 10 },
			{
				canRead: () => true,
				updatePath: async () => ({ body: longBody, hash: "h1", signature: "s1" }),
				isStored: () => false,
			},
		);
		expect(batch.items).toHaveLength(64);
		expect(batch.truncated).toBe(true);
		expect(batch.truncatedNotes).toBe(1);
		expect(batch.items[0]?.truncated).toBe(true);
	});
});

describe("pi-knowledge worker-transport close error preservation", () => {
	it("preserves the original worker.terminate() error during close() instead of swallowing it in finally", async () => {
		const cacheRoot = mkdtempSync(join(tmpdir(), "pi-knowledge-wt-"));
		try {
			const fakeWorker = Object.assign(new EventEmitter(), {
				threadId: 1,
				ref: vi.fn(),
				unref: vi.fn(),
				postMessage: vi.fn(),
				terminate: vi.fn(async () => {
					fakeWorker.emit("exit", 1);
					throw new Error("terminate-boom");
				}),
			});
			const factory = createKnowledgeWorkerTransportFactory(
				{
					createKnowledgeWorker: () => fakeWorker as never,
					knowledgeWorkerMetadata: () => ({ version: "1", source: "test", integrity: "test" }),
					emitKnowledgeWorkerLifecycle: vi.fn(),
				},
				{ knowledgeDirectory: () => cacheRoot },
				vi.fn(),
				null,
			);
			const transport = factory.create({
				binding: { vault: cacheRoot, vaultId: "v1" } as never,
			});
			// Trigger ready handshake failure so close() enters catch -> worker.terminate()
			fakeWorker.emit("error", new Error("init-fail"));
			// Reset closed to false to force waitUntilReady() rejection inside close() try block
			Reflect.set(transport, "closed", false);
			await expect(transport.close()).rejects.toThrow("terminate-boom");
		} finally {
			rmSync(cacheRoot, { recursive: true, force: true });
		}
	});
});
