import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ClassifierModel, createProvider } from "@earendil-works/pi-ai";
import { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalLayaEndpoint } from "./local-laya-bridge.js";
import { LocalLayaBridge, resolveLayaWorkerScriptPath } from "./local-laya-bridge.js";
import { LOCAL_LAYA_PROVIDER } from "./local-laya-runtime.js";
import { DECISION_QUESTIONS } from "./questions.js";

async function setupProvider(endpoint: LocalLayaEndpoint) {
	const runtime = await ModelRuntime.create();
	runtime.registerNativeProvider(
		createProvider({
			id: LOCAL_LAYA_PROVIDER,
			name: "Local Laya",
			baseUrl: endpoint.baseUrl,
			auth: {
				apiKey: {
					name: "Local Laya loopback token",
					resolve: async ({ signal }) => {
						signal.throwIfAborted();
						return { auth: { apiKey: endpoint.apiKey }, source: "local-laya-loopback" };
					},
				},
			},
			models: [
				{
					type: "classifier",
					id: endpoint.modelId,
					name: endpoint.modelId,
					api: "typesafe-system-one",
					provider: LOCAL_LAYA_PROVIDER,
					baseUrl: endpoint.baseUrl,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 64_000,
				},
			],
			classifiers: {
				"typesafe-system-one": typesafeSystemOneApi(),
			},
		}),
	);
	await runtime.refresh({ providers: [LOCAL_LAYA_PROVIDER], allowNetwork: false });
	return runtime;
}
const tempDirs: string[] = [];
const bridges: LocalLayaBridge[] = [];

const FAKE_WORKER_BODY = `
process.send?.({ type: "ready", pid: process.pid, loadMs: 0.5 });
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "ping") return process.send?.({ id: msg.id, ok: true, result: { pid: process.pid } });
	if (msg.type === "shutdown") { process.send?.({ id: msg.id, ok: true, result: { closed: true } }); process.exit(0); }
	if (msg.type !== "predict") return;
	const { state, questions } = msg.payload || {};
	const rerank = detectRecallRerank(state, questions);
	if (rerank) {
		const { presentSlots, presentStates, absentSlots } = buildRerankBatchInputs(rerank);
		const batch = presentStates.map((st) => {
			const hit = String(st.candidateSummary).toLowerCase().includes("atac");
			const p = hit ? 0.94 : 0.06;
			const c = hit ? p : 1 - p;
			return { answers: { relevant: { type: "noul", noul: p, confidence: c, answer_confidence: c } } };
		});
		return process.send?.({ id: msg.id, ok: true, result: assembleRerankAnswers(presentSlots, batch, absentSlots) });
	}
	const answers = {};
	for (const [qid, qdef] of Object.entries(questions || {})) {
		if (qdef.type === "score") {
			answers[qid] = { type: "score", score: 0.72, confidence: 0.86, answer_confidence: 0.86 };
		} else if (qdef.type === "choice") {
			const keys = Object.keys(qdef.criteria || {});
			const pick = keys.includes("genomics") ? "genomics" : (keys[0] || "none");
			const probs = Object.fromEntries(keys.map((k) => [k, k === pick ? 0.93 : 0.07 / Math.max(1, keys.length - 1)]));
			answers[qid] = { type: "choice", choice: pick, probabilities: probs, confidence: 0.93, answer_confidence: 0.93 };
		} else {
			answers[qid] = { type: "noul", noul: 0.91, confidence: 0.91, answer_confidence: 0.91 };
		}
	}
	process.send?.({ id: msg.id, ok: true, result: { answers } });
});
`;

function createFakeWorkerScript(): string {
	const dir = mkdtempSync(join(tmpdir(), "laya-harness-e2e-"));
	tempDirs.push(dir);
	const scriptPath = join(dir, "fake-laya-worker.mjs");
	const protoUrl = JSON.stringify(
		pathToFileURL(resolveLayaWorkerScriptPath().replace("laya-local-worker.mjs", "laya-protocol.mjs")).href,
	);
	writeFileSync(
		scriptPath,
		`import { assembleRerankAnswers, buildRerankBatchInputs, detectRecallRerank } from ${protoUrl};\n${FAKE_WORKER_BODY}`,
	);
	return scriptPath;
}

async function setupLocalRuntime() {
	const bridge = new LocalLayaBridge({
		modelDir: "/tmp/model-harness",
		runtimeDir: "/tmp/runtime-harness",
		modelId: "drone-laya-zh-en-v1",
		workerScriptPath: createFakeWorkerScript(),
	});
	bridges.push(bridge);
	const endpoint = await bridge.getEndpoint();
	const runtime = await setupProvider(endpoint);
	const model = runtime.getModelOfType("classifier", LOCAL_LAYA_PROVIDER, endpoint.modelId);
	return { endpoint, runtime, model };
}

async function assertChoiceAndScorePoints(runtime: ModelRuntime, model: ClassifierModel<string>) {
	const catalogRes = await runtime.classify(model, {
		state: { kind: "skill", name: "atac-peak-qc", description: "ATAC-seq peak calling QC" },
		questions: {
			domain: {
				type: "choice",
				instructions: "Which research capability domain does this skill belong to?",
				criteria: { genomics: "Genomics", "single-cell-omics": "Single-cell omics" },
			},
		},
	});
	expect(catalogRes.stopReason).toBe("stop");
	expect(catalogRes.answers.domain).toMatchObject({ type: "choice", choice: "genomics" });

	const routeRes = await runtime.classify(model, {
		state: { message: "Check ATAC-seq peak QC metrics for my samples" },
		questions: DECISION_QUESTIONS["bot-dispatch.v1"].questions,
	});
	expect(routeRes.stopReason).toBe("stop");
	expect(routeRes.answers.route?.type).toBe("choice");

	const scoreRes = await runtime.classify(model, {
		state: { bot: "literature", routine: "weekly", goal: "Check new ATAC-seq QC papers" },
		questions: DECISION_QUESTIONS["routine-screening.v1"].questions,
	});
	expect(scoreRes.stopReason).toBe("stop");
	expect(scoreRes.answers.worth).toMatchObject({ type: "score", score: 0.72, confidence: 0.86 });
}

async function assertBoolAndRerankPoints(runtime: ModelRuntime, model: ClassifierModel<string>) {
	const gateRes = await runtime.classify(model, {
		state: { request: "Check our previous ATAC-seq QC thresholds", projectTags: "", hasVault: "true" },
		questions: DECISION_QUESTIONS["recall-gate.v1"].questions,
	});
	expect(gateRes.stopReason).toBe("stop");
	expect(gateRes.answers.needVault).toMatchObject({ type: "bool", probability: 0.91 });

	const q0 = DECISION_QUESTIONS["recall-rerank.v1"].questions.c0;
	const q1 = DECISION_QUESTIONS["recall-rerank.v1"].questions.c1;
	expect(q0 && q1).toBeTruthy();
	if (!q0 || !q1) return;
	const rerankRes = await runtime.classify(model, {
		state: {
			request: "What ATAC-seq peak QC cutoff did we agree on?",
			candidates: "c0[atac-note]: ATAC-seq FRiP >= 0.2 cutoff\nc1[coffee]: Espresso roast notes",
		},
		questions: { c0: q0, c1: q1 },
	});
	expect(rerankRes.stopReason).toBe("stop");
	expect(rerankRes.answers.c0).toMatchObject({ type: "bool", probability: 0.94 });
	expect(rerankRes.answers.c1).toMatchObject({ type: "bool", probability: 0.06 });

	const memRes = await runtime.classify(model, {
		state: {
			userSummary: "Require FRiP >= 0.25 for ATAC-seq QC.",
			assistantSummary: "Noted.",
			toolsUsed: "",
		},
		questions: DECISION_QUESTIONS["memory-write-gate.v1"].questions,
	});
	expect(memRes.stopReason).toBe("stop");
	expect(memRes.answers.worthMemory).toMatchObject({ type: "bool", probability: 0.91 });
}

afterEach(async () => {
	while (bridges.length > 0) await bridges.pop()?.dispose();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Local Laya through Pi ModelRuntime.classify() (harness path E2E)", () => {
	it("registers native classifier provider with loopback auth and serves all 6 decision kinds", async () => {
		const { endpoint, runtime, model } = await setupLocalRuntime();
		expect(runtime.hasConfiguredAuth(LOCAL_LAYA_PROVIDER)).toBe(true);
		expect(model).toBeDefined();
		if (!model) return;
		expect((await runtime.getAuth(LOCAL_LAYA_PROVIDER))?.auth.apiKey).toBe(endpoint.apiKey);

		await assertChoiceAndScorePoints(runtime, model);
		await assertBoolAndRerankPoints(runtime, model);

		runtime.unregisterProvider(LOCAL_LAYA_PROVIDER);
		await runtime.refresh({ providers: [LOCAL_LAYA_PROVIDER], allowNetwork: false });
		expect(runtime.getModelOfType("classifier", LOCAL_LAYA_PROVIDER, endpoint.modelId)).toBeUndefined();
		expect(runtime.hasConfiguredAuth(LOCAL_LAYA_PROVIDER)).toBe(false);
	});
});

const realModelDir = process.env.LAYA_REAL_MODEL_DIR;
const realRuntimeDir = process.env.LAYA_REAL_RUNTIME_DIR;
const hasRealOnnx = Boolean(
	realModelDir &&
		realRuntimeDir &&
		existsSync(join(realModelDir, "laya.fp16.onnx")) &&
		existsSync(realRuntimeDir),
);

describe("Local Laya real ONNX through Pi ModelRuntime.classify()", () => {
	it.skipIf(!hasRealOnnx)(
		"runs real local ONNX inference when LAYA_REAL_* env is set",
		async () => {
			if (!realModelDir || !realRuntimeDir) return;
			const bridge = new LocalLayaBridge({
				modelDir: realModelDir,
				runtimeDir: realRuntimeDir,
				modelId: "drone-laya-zh-en-v1",
			});
			bridges.push(bridge);
			const endpoint = await bridge.getEndpoint();
			const runtime = await setupProvider(endpoint);
			const model = runtime.getModelOfType("classifier", LOCAL_LAYA_PROVIDER, endpoint.modelId);
			expect(model).toBeDefined();
			if (!model) return;
			const res = await runtime.classify(model, {
				state: {
					request: "Check our lab notes on ATAC-seq peak QC thresholds",
					projectTags: "",
					hasVault: "true",
				},
				questions: DECISION_QUESTIONS["recall-gate.v1"].questions,
			});
			expect(res.stopReason).toBe("stop");
			expect(res.answers.needVault?.type).toBe("bool");
		},
		30_000,
	);
});
