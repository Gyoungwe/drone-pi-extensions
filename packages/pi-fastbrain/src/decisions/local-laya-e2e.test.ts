import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { openConfig } from "../config.js";
import { askDecisionModel } from "./client.js";
import { createDecisionPoint } from "./decision-point.js";
import { LocalLayaBridge, type LocalLayaEndpoint, resolveLayaWorkerScriptPath } from "./local-laya-bridge.js";
import { createLocalLayaRuntime, type LocalLayaRuntime } from "./local-laya-runtime.js";
import { extractTarGz } from "./local-laya-tar.js";
import { DECISION_QUESTIONS, type DecisionQuestionSpec } from "./questions.js";

const REAL_MODEL_DIR = process.env.LAYA_REAL_RELEASE_DIR ?? "";
const REAL_ORT_TGZ = join(REAL_MODEL_DIR, "runtime", "ort-runtime-1.31.1-darwin-arm64.tgz");
const HAS_REAL_MODEL =
	process.platform === "darwin" &&
	process.arch === "arm64" &&
	existsSync(join(REAL_MODEL_DIR, "laya.fp16.onnx")) &&
	existsSync(join(REAL_MODEL_DIR, "laya.fp16.onnx.data")) &&
	existsSync(REAL_ORT_TGZ);

const tempDirs: string[] = [];
const runtimes: LocalLayaRuntime[] = [];
const bridges: LocalLayaBridge[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for condition");
}

function seedFakeLocalInstall(rootDir: string, modelId = "drone-laya-zh-en-v1"): string {
	const rtDir = join(rootDir, "runtime");
	const modelDir = join(rootDir, "models", modelId);
	mkdirSync(rtDir, { recursive: true });
	mkdirSync(join(modelDir, "tokenizer"), { recursive: true });
	writeFileSync(
		join(rtDir, ".ready.json"),
		JSON.stringify({ platformKey: "darwin-arm64", ortVersion: "1.31.1" }),
	);
	writeFileSync(join(modelDir, "laya.fp16.onnx"), "fake-onnx");
	writeFileSync(join(modelDir, "laya.fp16.onnx.data"), "fake-data");
	writeFileSync(join(modelDir, "rl_agent_config.json"), "{}");
	writeFileSync(join(modelDir, "tokenizer", "tokenizer.json"), "{}");
	writeFileSync(join(modelDir, "tokenizer", "tokenizer_config.json"), "{}");
	return modelDir;
}

function createFakeWorkerScript(): string {
	const dir = makeTempDir("laya-e2e-worker-");
	const scriptPath = join(dir, "fake-worker.mjs");
	const body = `
process.send?.({ type: "ready", pid: process.pid, loadMs: 1.0 });
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "ping") return process.send?.({ id: msg.id, ok: true, result: { pid: process.pid } });
	if (msg.type === "shutdown") { process.send?.({ id: msg.id, ok: true, result: { closed: true } }); process.exit(0); }
	if (msg.type !== "predict") return;
	const answers = {};
	for (const [qid, qdef] of Object.entries(msg.payload?.questions || {})) {
		if (qdef.type === "score") answers[qid] = { type: "score", score: 0.86, confidence: 0.91, answer_confidence: 0.91 };
		else if (qdef.type === "choice") {
			const keys = Object.keys(qdef.criteria || {});
			const pick = keys[0] || "none";
			const probs = Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.92 : 0.08 / Math.max(1, keys.length - 1)]));
			answers[qid] = { type: "choice", choice: pick, probabilities: probs, confidence: 0.92, answer_confidence: 0.92 };
		} else answers[qid] = { type: "noul", noul: 0.89, confidence: 0.89, answer_confidence: 0.89 };
	}
	process.send?.({ id: msg.id, ok: true, result: { answers } });
});
`;
	writeFileSync(scriptPath, body);
	return scriptPath;
}

function setupDeterministicFixture() {
	const agentDir = makeTempDir("laya-e2e-agent-");
	const rootDir = join(agentDir, "drone", "local-laya");
	const workerScriptPath = createFakeWorkerScript();
	const localLaya = createLocalLayaRuntime({
		agentDir: () => agentDir,
		platform: "darwin",
		arch: "arm64",
		rootDir,
		bridgeOverrides: { workerScriptPath, nodeBinary: process.execPath, idleTimeoutMs: 60_000 },
	});
	runtimes.push(localLaya);
	const dp = createDecisionPoint({ agentDir: () => agentDir, localLaya });
	return { agentDir, rootDir, localLaya, dp };
}

afterEach(async () => {
	while (runtimes.length > 0) await runtimes.pop()?.dispose();
	while (bridges.length > 0) await bridges.pop()?.dispose();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Local Laya deterministic wiring (CI)", () => {
	it("rejects a runtime installed for the wrong ABI or ORT release", async () => {
		const { rootDir, localLaya } = setupDeterministicFixture();
		seedFakeLocalInstall(rootDir);
		const path = join(rootDir, "runtime", ".ready.json");
		for (const meta of [
			{ platformKey: "unknown", ortVersion: "1.31.1" },
			{ platformKey: `${process.platform}-${process.arch}`, ortVersion: "0.0.0" },
		]) {
			writeFileSync(path, JSON.stringify(meta));
			expect((await localLaya.getStatus()).runtimeReady).toBe(false);
		}
	});
	it("routes keyless local decisions and silent pre-install fallback", async () => {
		const { rootDir, localLaya, dp } = setupDeterministicFixture();
		await dp.saveSettings({ enabled: true, engine: "laya-local" });

		const notInstalledConn = await localLaya.testConnection(true);
		expect(notInstalledConn.ok).toBe(false);
		expect(notInstalledConn.message).toContain("本地 Laya");

		const fallbackDec = await dp.decide({
			question: "routine-screening.v1",
			input: { bot: "literature", routine: "daily-digest", goal: "Check new single-cell papers" },
		});
		expect(fallbackDec.source).toBe("fallback");
		expect(fallbackDec.reason).toBe("local-not-installed");

		seedFakeLocalInstall(rootDir, "drone-laya-zh-en-v1");
		const directConn = await localLaya.testConnection(true);
		expect(directConn.ok).toBe(true);
		expect(directConn.model).toBe("drone-laya-zh-en-v1");
		expect(directConn.availableModels).toEqual(["drone-laya-zh-en-v1"]);
		expect((await dp.testConnection()).ok).toBe(true);

		const modelDec = await dp.decide({
			question: "routine-screening.v1",
			input: { bot: "literature", routine: "daily-digest", goal: "Check new single-cell papers" },
		});
		expect(modelDec.source).toBe("model");
		expect(modelDec.verdicts.worth?.value).toBe(0.86);
	});
});

describe("Local Laya public settings, and uninstall (CI)", () => {
	it("wires public mode, and stops worker before uninstalling disk files", async () => {
		const { agentDir, rootDir, localLaya, dp } = setupDeterministicFixture();
		seedFakeLocalInstall(rootDir, "drone-laya-zh-en-v1");
		await dp.saveSettings({ enabled: true, engine: "laya-local" });
		await dp.testConnection();

		const cfg = openConfig(() => agentDir);
		expect(await cfg.read()).toEqual({ mode: "local", keySet: false });
		expect((await localLaya.resolveActiveEndpoint())?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
		const settingsView = await dp.getSettings();
		expect(settingsView.engine).toBe("laya-local");
		expect(settingsView.apiKeySet).toBe(false);
		expect(settingsView.localLaya?.state).toBe("running");
		const pidBefore = localLaya.getWorkerPid();
		expect(pidBefore).not.toBeNull();
		const afterUninstall = await localLaya.uninstall();
		expect(afterUninstall.installed).toBe(false);
		expect(afterUninstall.state).toBe("not-installed");
		expect(localLaya.getWorkerPid()).toBeNull();
		if (pidBefore !== null) await waitFor(() => !isPidAlive(pidBefore));
		expect(existsSync(join(rootDir, "models"))).toBe(false);
		expect(existsSync(join(rootDir, "runtime"))).toBe(false);
	});
});

const CATALOG_CLASSIFY_SPEC: DecisionQuestionSpec = {
	kind: "choice",
	purpose: "Real model E2E check for catalog-classify.v1",
	questions: {
		domain: {
			type: "choice",
			instructions:
				"Which research capability domain does this assistant capability (a skill, tool, MCP server or connector) belong to?",
			criteria: {
				literature: "Literature Search & Reading",
				bioinformatics: "Bioinformatics & Genomics",
				knowledge: "Knowledge Vault & Notes",
				writing: "Academic Writing & Polishing",
			},
		},
	},
	egress: { kind: 32, name: 200, description: 1000 },
	threshold: 0.3,
	fallback: () => ({ domain: "literature" }),
};

const TURN_ROUTING_SPEC: DecisionQuestionSpec = {
	kind: "choice",
	purpose: "Real model E2E check for turn-routing.v1",
	questions: {
		domain: {
			type: "choice",
			instructions: "Which research capability domain does the user's `message` need, if any?",
			criteria: {
				literature: "Literature Search & Reading",
				bioinformatics: "Bioinformatics & Genomics",
				knowledge: "Knowledge Vault & Notes",
				none: "Not about any of these domains",
			},
		},
	},
	egress: { message: 2000 },
	threshold: 0.3,
	fallback: () => ({ domain: "none" }),
};

async function invokeRealPoint(
	ep: LocalLayaEndpoint,
	label: string,
	spec: DecisionQuestionSpec,
	state: Record<string, string>,
) {
	const t0 = performance.now();
	const res = await askDecisionModel(
		{ baseUrl: ep.baseUrl, model: ep.modelId, apiKey: ep.apiKey, timeoutMs: 25_000 },
		spec,
		{ state, questions: spec.questions },
	);
	const ms = Math.round((performance.now() - t0) * 10) / 10;
	expect(res.ok, `${label} failed: ${JSON.stringify(res)}`).toBe(true);
	console.log(`[REAL-LAYA-E2E] ${label} (${ms}ms):`, JSON.stringify(res.ok ? res.verdicts : res));
	return { res, ms };
}

async function runRoutingAndScreeningPoints(ep: LocalLayaEndpoint): Promise<void> {
	const d1 = await invokeRealPoint(ep, "1.catalog-classify.v1", CATALOG_CLASSIFY_SPEC, {
		kind: "skill",
		name: "deseq2-differential-expression",
		description: "Run RNA-seq count normalization and DESeq2 differential gene expression analysis in R.",
	});
	expect(d1.res.ok && typeof d1.res.verdicts.domain?.value).toBe("string");

	const d2 = await invokeRealPoint(ep, "2.turn-routing.v1", TURN_ROUTING_SPEC, {
		message: "请帮我检索 PubMed 上 2025 年关于单细胞空间转录组整合方法的最新综述论文",
	});
	expect(d2.res.ok && typeof d2.res.verdicts.domain?.value).toBe("string");

	const d3 = await invokeRealPoint(ep, "3.routine-screening.v1", DECISION_QUESTIONS["routine-screening.v1"], {
		bot: "literature",
		routine: "weekly-preprint-watch",
		goal: "Check bioRxiv for new single-cell RNA-seq foundation model preprints relevant to our project",
	});
	if (d3.res.ok) {
		const score = Number(d3.res.verdicts.worth?.value);
		expect(score).toBeGreaterThanOrEqual(0);
		expect(score).toBeLessThanOrEqual(1);
	}
}

async function runRecallAndMemoryPoints(ep: LocalLayaEndpoint): Promise<void> {
	const d4 = await invokeRealPoint(ep, "4.recall-gate.v1", DECISION_QUESTIONS["recall-gate.v1"], {
		request: "我们上周那批单细胞聚类参数和之前记在知识库里的质控阈值分别是多少？",
		projectTags: "scrna-seq,qc,clustering",
		hasVault: "true",
	});
	if (d4.res.ok) {
		expect(typeof d4.res.verdicts.needVault?.value).toBe("boolean");
		expect(typeof d4.res.verdicts.needSessionRecall?.value).toBe("boolean");
		expect(typeof d4.res.verdicts.needTemporal?.value).toBe("boolean");
	}

	const d5 = await invokeRealPoint(ep, "5.recall-rerank.v1", DECISION_QUESTIONS["recall-rerank.v1"], {
		request: "DESeq2 差异表达分析如何设置批次效应 design 公式？",
		candidates: [
			"c0[vault-deseq2]: DESeq2 multi-factor design formula ~ batch + condition for batch effect correction",
			"c1[note-lunch]: Team Friday lunch restaurant reservation notes",
			"c2[vault-qc]: FastQC adapter trimming parameters for paired-end reads",
		].join("\n"),
	});
	if (d5.res.ok) {
		expect(typeof d5.res.verdicts.c0?.value).toBe("boolean");
		expect(typeof d5.res.verdicts.c1?.value).toBe("boolean");
		expect(typeof d5.res.verdicts.c2?.value).toBe("boolean");
	}

	const d6 = await invokeRealPoint(ep, "6.memory-write-gate.v1", DECISION_QUESTIONS["memory-write-gate.v1"], {
		userSummary:
			"以后所有 RNA-seq 差异分析默认使用 DESeq2 的 apeglm LFC shrinkage，并且记录 mt% 过滤阈值 15%。",
		assistantSummary: "已确认并整理了 DESeq2 apeglm 收缩与线粒体比例 15% 质控规范，供后续分析复用。",
		toolsUsed: "read,write",
	});
	if (d6.res.ok) {
		expect(typeof d6.res.verdicts.worthMemory?.value).toBe("boolean");
		expect(typeof d6.res.verdicts.worthVault?.value).toBe("boolean");
	}
}

describe.skipIf(!HAS_REAL_MODEL)("Local Laya real ONNX model 6-decision-point E2E", () => {
	it("runs all 6 decision points via loopback HTTP + real ONNX worker, idles out, and auto-restarts", async () => {
		const runtimeDir = makeTempDir("laya-real-ort-");
		await extractTarGz(REAL_ORT_TGZ, runtimeDir);

		const bridge = new LocalLayaBridge({
			modelDir: REAL_MODEL_DIR,
			runtimeDir,
			modelId: "drone-laya-zh-en-v1",
			idleTimeoutMs: 400,
			startupTimeoutMs: 30_000,
			requestTimeoutMs: 30_000,
			workerScriptPath: resolveLayaWorkerScriptPath(),
			nodeBinary: process.execPath,
		});
		bridges.push(bridge);

		const ep = await bridge.getEndpoint();
		await runRoutingAndScreeningPoints(ep);
		await runRecallAndMemoryPoints(ep);

		const firstPid = bridge.getWorkerPid();
		expect(firstPid).not.toBeNull();
		await waitFor(() => bridge.getWorkerPid() === null && firstPid !== null && !isPidAlive(firstPid), 5_000);
		expect(bridge.getRuntimeState()).toBe("ready-idle");

		const d7 = await invokeRealPoint(
			ep,
			"7.auto-restart-after-idle",
			DECISION_QUESTIONS["memory-write-gate.v1"],
			{ userSummary: "好的谢谢", assistantSummary: "不客气，有问题随时告诉我。", toolsUsed: "" },
		);
		const secondPid = bridge.getWorkerPid();
		expect(d7.res.ok).toBe(true);
		expect(secondPid).not.toBeNull();
		expect(secondPid).not.toBe(firstPid);
		console.log(
			`[REAL-LAYA-E2E] idle-exit & auto-restart: pid1=${firstPid} -> exited -> pid2=${secondPid} (${d7.ms}ms)`,
		);
	}, 90_000);
});
