import { describe, expect, it } from "vitest";
import { classifyEmbeddingDegradation } from "../src/core/hybrid-fusion.js";
import { validateSemanticConfig } from "../src/core/semantic-settings.js";
import { relatedForMemory } from "../src/core/service-memory.js";
import { searchKnowledgeNotes } from "../src/core/service-search.js";
import type {
	KnowledgeServiceDependencies,
	KnowledgeServiceHost,
	KnowledgeTicketState,
} from "../src/core/service-types.js";

function makeMockService(options: {
	totalVectors: number;
	scopedVectors: number;
	localEmbedder: KnowledgeServiceHost["localEmbedder"];
}): { service: KnowledgeServiceHost; deps: KnowledgeServiceDependencies } {
	const state: KnowledgeTicketState = {
		cwd: "/tmp/proj",
		project: "demo",
		queryHash: "qh",
		query: "test",
		navigation: [],
		linkedWiki: [],
		readWiki: new Map(),
		reads: new Map(),
		createdAt: Date.now(),
	};
	const service = {
		binding: { vault: "/tmp/vault", vaultId: "v1", revision: 1 },
		tickets: new Map([["t1", state]]),
		semanticCandidateProvider: null,
		localEmbedder: options.localEmbedder,
		check: async () => state,
		request: async (op: string) => {
			if (op === "search") {
				return {
					query: "test",
					revision: 1,
					coverage: "ready",
					complete: true,
					hits: [{ path: "Library/Alpha.md", title: "Alpha", hash: "h1", kind: "note", text: "Alpha body" }],
					semantic: { vectors: options.totalVectors, paths: options.totalVectors > 0 ? 1 : 0 },
				};
			}
			if (op === "status") {
				return {
					revision: 1,
					problems: [],
					categoryCounts: {},
					stats: {},
					semanticScoped: { vectors: options.scopedVectors, paths: options.scopedVectors > 0 ? 1 : 0 },
				};
			}
			if (op === "graphNeighbors") return { items: [] };
			return {};
		},
	} as unknown as KnowledgeServiceHost;

	const deps = {
		config: { settings: () => ({ reviewMode: "off" }) },
		semantic: {
			readSemanticSettings: async () => ({
				version: 1 as const,
				revision: 1,
				updatedAt: new Date(0).toISOString(),
				...validateSemanticConfig({ provider: "local" }),
			}),
		},
	} as unknown as KnowledgeServiceDependencies;

	return { service, deps };
}

describe("PM-417 empty-target zero-inference short-circuit", () => {
	it("short-circuits with 0 embed calls when target vault or scope has 0 vector chunks", async () => {
		let embedCalls = 0;
		const { service, deps } = makeMockService({
			totalVectors: 0,
			scopedVectors: 0,
			localEmbedder: async () => {
				embedCalls += 1;
				return { vectors: [new Array(384).fill(1)], dimension: 384 };
			},
		});
		const res = await searchKnowledgeNotes(service, deps, "t1", "/tmp/proj", { query: "血管瘤消退" });
		expect(embedCalls).toBe(0);
		expect(res.hits).toHaveLength(1);
		expect(res.semantic?.degradedToLexical).toBe(false);
	});

	it("short-circuits with 0 embed calls when scoped fingerprint has 0 vectors even if total > 0", async () => {
		let embedCalls = 0;
		const { service, deps } = makeMockService({
			totalVectors: 50,
			scopedVectors: 0,
			localEmbedder: async () => {
				embedCalls += 1;
				return { vectors: [new Array(384).fill(1)], dimension: 384 };
			},
		});
		const res = await searchKnowledgeNotes(service, deps, "t1", "/tmp/proj", { query: "IH involution" });
		expect(embedCalls).toBe(0);
		expect(res.hits).toHaveLength(1);
	});

	it("does not falsely short-circuit cross-project scopeMode='all' when current project has 0 vectors", async () => {
		let embedCalls = 0;
		const { service, deps } = makeMockService({
			totalVectors: 50,
			scopedVectors: 0,
			localEmbedder: async () => {
				embedCalls += 1;
				return { vectors: [new Array(384).fill(1)], dimension: 384 };
			},
		});
		await searchKnowledgeNotes(service, deps, "t1", "/tmp/proj", {
			query: "IH involution",
			scopeMode: "all",
		});
		expect(embedCalls).toBe(1);
	});

	it("short-circuits relatedForMemory with 0 embed calls when vault has 0 vectors", async () => {
		let embedCalls = 0;
		const { service, deps } = makeMockService({
			totalVectors: 0,
			scopedVectors: 0,
			localEmbedder: async () => {
				embedCalls += 1;
				return { vectors: [new Array(384).fill(1)], dimension: 384 };
			},
		});
		const items = await relatedForMemory(service, deps, { query: "血管瘤消退" });
		expect(embedCalls).toBe(0);
		expect(items).toHaveLength(1);
	});
});

describe("PM-474 data-before-index & structured degradation JSON round-trip", () => {
	it("degrades seamlessly to lexical hits with JSON-serializable degradation fields on download failure", async () => {
		const { service, deps } = makeMockService({
			totalVectors: 10,
			scopedVectors: 10,
			localEmbedder: async () => {
				throw new Error("All download mirrors failed for onnx/model_quantized.onnx: HTTP 503");
			},
		});
		const res = await searchKnowledgeNotes(service, deps, "t1", "/tmp/proj", { query: "Alpha" });
		expect(res.hits).toHaveLength(1);
		expect(res.hits[0].path).toBe("Library/Alpha.md");
		expect(res.semantic).toMatchObject({
			degradedToLexical: true,
			embeddingUnavailableReason: "download-failed",
		});
		expect(res.semantic?.downloadError).toMatch(/download mirrors failed/i);
		expect(res.retrievalMetrics?.degradedToLexical).toBe(true);
		expect(res.retrievalMetrics?.embeddingUnavailableReason).toBe("download-failed");
		expect(JSON.parse(JSON.stringify(res.semantic))).toEqual(res.semantic);
	});

	it("classifies timeout, not-installed, download-failed, and inference-error cleanly", () => {
		expect(classifyEmbeddingDegradation("semantic deadline exceeded")).toEqual({
			degradedToLexical: true,
			embeddingUnavailableReason: "timeout",
		});
		expect(classifyEmbeddingDegradation("Local embedding model is not installed")).toEqual({
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed",
		});
		expect(classifyEmbeddingDegradation("ONNX runtime crash")).toEqual({
			degradedToLexical: true,
			embeddingUnavailableReason: "inference-error",
		});
	});
});
