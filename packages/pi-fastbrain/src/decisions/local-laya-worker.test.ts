import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readVerdicts } from "./client.js";
import { resolveLayaWorkerScriptPath } from "./local-laya-bridge.js";
import { DECISION_QUESTIONS } from "./questions.js";

interface DecodedAnswer {
	readonly type: "choice" | "score" | "noul";
	readonly choice?: string;
	readonly score?: number;
	readonly noul?: number;
	readonly probabilities?: Record<string, number>;
	readonly confidence: number;
	readonly answer_confidence: number;
}

interface LayaProtocolModule {
	buildSequence: (
		encode: (text: string) => number[],
		ids: { cls: number; sep: number; mask: number; pad: number; maskTok: string },
		state: unknown,
		q: unknown,
		maxLen: number,
		headMaxLen: number,
	) => { ids: number[]; markers: number[] };
	decodeAnswer: (q: unknown, logitsRow: number[], k: number, temp: number) => DecodedAnswer;
	temperatureFor: (cfg: Record<string, unknown>, qtype: number, k: number) => number;
	toInternalQuestion: (qdef: unknown) => unknown;
	parseRerankCandidates: (text: string) => Map<string, { title: string; summary: string }>;
	detectRecallRerank: (state: unknown, questions: unknown) => unknown;
	buildRerankBatchInputs: (rerank: unknown) => {
		presentSlots: string[];
		presentStates: Array<Record<string, string>>;
		absentSlots: string[];
	};
	assembleRerankAnswers: (
		presentSlots: string[],
		batchResults: Array<{ answers: Record<string, DecodedAnswer> }>,
		absentSlots: string[],
	) => { answers: Record<string, DecodedAnswer> };
}

interface LayaWorkerModule {
	createLocalLayaRunner: (options: {
		modelDir: string;
		threads?: number;
		ortModule?: unknown;
		TokenizerClass?: unknown;
	}) => Promise<{
		predict: (state: unknown, questions: unknown) => Promise<{ answers: Record<string, DecodedAnswer> }>;
		close: () => Promise<void>;
	}>;
}

const workerScriptPath = resolveLayaWorkerScriptPath();
const protocolPath = join(dirname(workerScriptPath), "laya-protocol.mjs");
const loadProtocol = async (): Promise<LayaProtocolModule> =>
	(await import(pathToFileURL(protocolPath).href)) as LayaProtocolModule;
const loadWorker = async (): Promise<LayaWorkerModule> =>
	(await import(pathToFileURL(workerScriptPath).href)) as LayaWorkerModule;

const tempDirs: string[] = [];

function makeModelDir(layout: "nested" | "root" = "nested"): string {
	const dir = mkdtempSync(join(tmpdir(), "laya-worker-test-"));
	tempDirs.push(dir);
	writeFileSync(
		join(dir, "rl_agent_config.json"),
		JSON.stringify({
			encoder: "jhu-clsp/mmBERT-base",
			max_len: 128,
			head_max_len: 64,
			temperature: [2.0, 1.5, 1.7],
		}),
	);
	const tokDir = layout === "nested" ? join(dir, "tokenizer") : dir;
	if (layout === "nested") mkdirSync(tokDir, { recursive: true });
	writeFileSync(join(tokDir, "tokenizer.json"), JSON.stringify({ model: { vocab: {} } }));
	writeFileSync(
		join(tokDir, "tokenizer_config.json"),
		JSON.stringify({
			cls_token: "<bos>",
			sep_token: "<eos>",
			mask_token: "<mask>",
			pad_token: "<pad>",
		}),
	);
	writeFileSync(join(dir, "laya.fp16.onnx"), "stub-onnx");
	writeFileSync(join(dir, "laya.fp16.onnx.data"), "stub-data");
	return dir;
}

class FakeTokenizer {
	private readonly special = new Map<string, number>([
		["<bos>", 1],
		["<eos>", 2],
		["<mask>", 3],
		["<pad>", 0],
	]);

	token_to_id(token: string): number | undefined {
		return this.special.get(token);
	}

	encode(text: string): { ids: number[] } {
		const ids: number[] = [];
		for (let i = 0; i < Math.min(text.length, 64); i++) {
			ids.push(10 + (text.charCodeAt(i) % 50));
		}
		return { ids };
	}
}

class FakeTensor {
	readonly type: string;
	readonly data: BigInt64Array | Uint8Array | Float32Array;
	readonly dims: number[];

	constructor(type: string, data: BigInt64Array | Uint8Array | Float32Array, dims: number[]) {
		this.type = type;
		this.data = data;
		this.dims = dims;
	}
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("laya-protocol pure helpers", () => {
	it("builds mmBERT sequence with <bos>/<eos>/<mask> and scrubs literal mask token", async () => {
		const proto = await loadProtocol();
		const ids = { cls: 1, sep: 2, mask: 3, pad: 0, maskTok: "<mask>" };
		const encodedTexts: string[] = [];
		const encode = (text: string) => {
			encodedTexts.push(text);
			return [10, 11];
		};
		const q = proto.toInternalQuestion({
			type: "bool",
			instructions: "Does <mask> hold?",
			criteria: { true: "yes", false: "no" },
		});
		const seq = proto.buildSequence(encode, ids, { text: "value <mask> here" }, q, 64, 32);
		expect(seq.ids[0]).toBe(1);
		expect(seq.ids.at(-1)).toBe(2);
		expect(seq.markers).toHaveLength(2);
		for (const pos of seq.markers) {
			expect(seq.ids[pos]).toBe(3);
		}
		expect(encodedTexts.some((t) => t.includes("<mask>"))).toBe(false);
	});

	it("normalizes score expected value from [0, k-1] into [0, 1] and passes client.ts readVerdicts", async () => {
		const proto = await loadProtocol();
		const q = proto.toInternalQuestion(DECISION_QUESTIONS["routine-screening.v1"].questions.worth);
		const ans = proto.decodeAnswer(q, [-5.0, 0.0, 6.0], 3, 1.0);
		expect(ans.type).toBe("score");
		expect(ans.score).toBeGreaterThan(0.95);
		expect(ans.score).toBeLessThanOrEqual(1);
		expect(ans.confidence).toBeGreaterThan(0.95);
		expect(ans.answer_confidence).toBe(ans.confidence);

		const verdicts = readVerdicts(DECISION_QUESTIONS["routine-screening.v1"], {
			worth: { type: "score", score: ans.score ?? -1, confidence: ans.confidence },
		});
		expect(verdicts).toBeDefined();
		expect(verdicts?.worth?.value).toBe(ans.score);
		expect(verdicts?.worth?.confidence).toBe(ans.confidence);

		const midAns = proto.decodeAnswer(q, [0.0, 0.0, 0.0], 3, 1.0);
		expect(midAns.score).toBe(0.5);
	});

	it("decodes choice and noul answers with calibrated temperature and confidence", async () => {
		const proto = await loadProtocol();
		const cfg = { temperature: [2.0, 1.5, 1.7] };
		expect(proto.temperatureFor(cfg, 0, 4)).toBe(2.0);
		expect(proto.temperatureFor(cfg, 1, 3)).toBe(1.5);
		expect(proto.temperatureFor(cfg, 2, 2)).toBe(1.7);

		const choiceQ = proto.toInternalQuestion({
			type: "choice",
			instructions: "Pick route",
			criteria: { none: "No route", lit: "Literature" },
		});
		const choiceAns = proto.decodeAnswer(choiceQ, [0.2, 4.2], 2, 2.0);
		expect(choiceAns.type).toBe("choice");
		expect(choiceAns.choice).toBe("lit");
		expect(choiceAns.confidence).toBe(choiceAns.probabilities?.lit);
		expect(choiceAns.answer_confidence).toBe(choiceAns.confidence);

		const noulQ = proto.toInternalQuestion({ type: "noul", instructions: "Relevant?" });
		const noulAns = proto.decodeAnswer(noulQ, [-2.0, 2.0], 2, 1.0);
		expect(noulAns.type).toBe("noul");
		expect(noulAns.noul).toBeGreaterThan(0.9);
		expect(noulAns.confidence).toBe(noulAns.noul);
	});
});

describe("laya-protocol recall-rerank unpacking", () => {
	it("detects and unpacks recall-rerank.v1 c0..cN candidates and marks absent slots false", async () => {
		const proto = await loadProtocol();
		const state = {
			request: "How did we normalize DESeq2 counts?",
			candidates: "c0[vault/deseq2.md]: DESeq2 median-of-ratios setup\nc1[session-1]: unrelated weather note",
		};
		const questions = {
			c0: { type: "noul", instructions: "Is c0 relevant?" },
			c1: { type: "noul", instructions: "Is c1 relevant?" },
			c2: { type: "noul", instructions: "Is c2 relevant?" },
		};
		const parsed = proto.parseRerankCandidates(state.candidates);
		expect(parsed.get("c0")).toEqual({ title: "vault/deseq2.md", summary: "DESeq2 median-of-ratios setup" });

		const rerank = proto.detectRecallRerank(state, questions);
		expect(rerank).not.toBeNull();
		const { presentSlots, presentStates, absentSlots } = proto.buildRerankBatchInputs(rerank);
		expect(presentSlots).toEqual(["c0", "c1"]);
		expect(absentSlots).toEqual(["c2"]);
		expect(presentStates[0]).toEqual({
			request: "How did we normalize DESeq2 counts?",
			candidateSource: "recalled",
			candidateTitle: "vault/deseq2.md",
			candidateSummary: "DESeq2 median-of-ratios setup",
		});

		const assembled = proto.assembleRerankAnswers(
			presentSlots,
			[
				{ answers: { relevant: { type: "noul", noul: 0.92, confidence: 0.92, answer_confidence: 0.92 } } },
				{ answers: { relevant: { type: "noul", noul: 0.08, confidence: 0.92, answer_confidence: 0.92 } } },
			],
			absentSlots,
		);
		expect(assembled.answers.c0?.noul).toBe(0.92);
		expect(assembled.answers.c1?.noul).toBe(0.08);
		expect(assembled.answers.c2).toEqual({ type: "noul", noul: 0, confidence: 1, answer_confidence: 1 });
	});
});

function createFakeOrt() {
	const createdCalls: Array<{ path: string; opts: Record<string, unknown> }> = [];
	const runCalls: Array<{ batchSize: number; numMarkers: number }> = [];
	const state = { released: false };
	const fakeOrt = {
		Tensor: FakeTensor,
		InferenceSession: {
			create: async (onnxPath: string, opts: Record<string, unknown>) => {
				createdCalls.push({ path: onnxPath, opts });
				return {
					run: async (feeds: Record<string, FakeTensor>) => {
						const dims = feeds.marker_pos?.dims ?? [0, 0];
						const batchSize = dims[0] ?? 0;
						const numMarkers = dims[1] ?? 0;
						runCalls.push({ batchSize, numMarkers });
						const logits = new Float32Array(batchSize * numMarkers);
						for (let r = 0; r < batchSize; r++) {
							logits[r * numMarkers + 0] = r === 0 ? -2.0 : 3.0;
							logits[r * numMarkers + 1] = r === 0 ? 3.0 : -2.0;
						}
						return { logits: { data: logits }, act_logits: { data: new Float32Array(batchSize) } };
					},
					release: async () => {
						state.released = true;
					},
				};
			},
		},
	};
	return { fakeOrt, createdCalls, runCalls, state };
}

describe("createLocalLayaRunner with mocked ORT session", () => {
	it("enforces CPU EP, allow_spinning=0, external .data path, and batches recall-rerank in one session.run", async () => {
		const { createLocalLayaRunner } = await loadWorker();
		const modelDir = makeModelDir("nested");
		const { fakeOrt, createdCalls, runCalls, state } = createFakeOrt();

		const runner = await createLocalLayaRunner({
			modelDir,
			threads: 16,
			ortModule: fakeOrt,
			TokenizerClass: FakeTokenizer,
		});

		expect(createdCalls).toHaveLength(1);
		expect(createdCalls[0]?.path).toBe(join(modelDir, "laya.fp16.onnx"));
		expect(createdCalls[0]?.opts.executionProviders).toEqual(["cpu"]);
		expect(createdCalls[0]?.opts.intraOpNumThreads).toBe(4);
		expect(createdCalls[0]?.opts.interOpNumThreads).toBe(1);
		expect(createdCalls[0]?.opts.enableCpuMemArena).toBe(false);
		expect(createdCalls[0]?.opts.extra).toEqual({ session: { intra_op: { allow_spinning: "0" } } });

		const rerankRes = await runner.predict(
			{
				request: "Find PCA notes",
				candidates: "c0[pca.md]: PCA batch correction notes\nc1[readme.md]: Install instructions",
			},
			{
				c0: { type: "noul", instructions: "Is c0 relevant?" },
				c1: { type: "noul", instructions: "Is c1 relevant?" },
				c2: { type: "noul", instructions: "Is c2 relevant?" },
			},
		);
		expect(runCalls).toHaveLength(1);
		expect(runCalls[0]).toEqual({ batchSize: 2, numMarkers: 2 });
		expect(rerankRes.answers.c0?.noul).toBeGreaterThan(0.9);
		expect(rerankRes.answers.c1?.noul).toBeLessThan(0.1);
		expect(rerankRes.answers.c2?.noul).toBe(0);

		await runner.close();
		expect(state.released).toBe(true);
	});

	it("supports root-level tokenizer.json fallback layout", async () => {
		const { createLocalLayaRunner } = await loadWorker();
		const modelDir = makeModelDir("root");
		const fakeOrt = {
			Tensor: FakeTensor,
			InferenceSession: {
				create: async () => ({
					run: async () => ({
						logits: { data: new Float32Array([-3, 0, 4]) },
						act_logits: { data: new Float32Array([0.1]) },
					}),
					release: async () => undefined,
				}),
			},
		};
		const runner = await createLocalLayaRunner({
			modelDir,
			ortModule: fakeOrt,
			TokenizerClass: FakeTokenizer,
		});
		const out = await runner.predict(
			{ bot: "literature", routine: "daily", goal: "check new papers" },
			DECISION_QUESTIONS["routine-screening.v1"].questions,
		);
		expect(out.answers.worth?.type).toBe("score");
		expect(out.answers.worth?.score).toBeGreaterThanOrEqual(0);
		expect(out.answers.worth?.score).toBeLessThanOrEqual(1);
		await runner.close();
	});
});

describe("P1-9: rerank candidate bracket parsing", () => {
	it("parses rerank candidates whose IDs or titles contain nested square brackets", async () => {
		const { parseRerankCandidates } = await loadProtocol();
		const text = [
			"c0[Notes/Foo[v2].md]: DESeq2 protocol with [batch]: cohort-A",
			"c1[Experiments/Run[1][final].md]: QC summary for replicate [3]",
			"c2[plain.md]: simple summary",
		].join("\n");
		const parsed = parseRerankCandidates(text);
		expect(parsed.get("c0")).toEqual({
			title: "Notes/Foo[v2].md",
			summary: "DESeq2 protocol with [batch]: cohort-A",
		});
		expect(parsed.get("c1")).toEqual({
			title: "Experiments/Run[1][final].md",
			summary: "QC summary for replicate [3]",
		});
		expect(parsed.get("c2")).toEqual({
			title: "plain.md",
			summary: "simple summary",
		});
	});
});
