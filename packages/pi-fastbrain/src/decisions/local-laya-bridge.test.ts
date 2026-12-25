import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { askDecisionModel, probeDecisionModel } from "./client.js";
import {
	LocalLayaBridge,
	resolveLayaWorkerRuntime,
	resolveLayaWorkerScriptPath,
} from "./local-laya-bridge.js";
import { DECISION_QUESTIONS } from "./questions.js";

const tempDirs: string[] = [];
const bridges: LocalLayaBridge[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const FAKE_WORKER_BODY = `
const modelDir = process.env.LAYA_MODEL_DIR || "";
process.send?.({ type: "ready", pid: process.pid, loadMs: 1.2 });
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "ping") return process.send?.({ id: msg.id, ok: true, result: { pid: process.pid, modelDir } });
	if (msg.type === "shutdown") { process.send?.({ id: msg.id, ok: true, result: { closed: true } }); process.exit(0); }
	if (msg.type !== "predict") return;
	const { state, questions } = msg.payload || {};
	const rerank = detectRecallRerank(state, questions);
	if (rerank) {
		const { presentSlots, presentStates, absentSlots } = buildRerankBatchInputs(rerank);
		const batch = presentStates.map((st) => {
			const hit = String(st.candidateSummary).toLowerCase().includes("deseq2");
			const p = hit ? 0.91 : 0.09;
			const c = hit ? p : 1 - p;
			return { answers: { relevant: { type: "noul", noul: p, confidence: c, answer_confidence: c } } };
		});
		return process.send?.({ id: msg.id, ok: true, result: assembleRerankAnswers(presentSlots, batch, absentSlots) });
	}
	const answers = {};
	for (const [qid, qdef] of Object.entries(questions || {})) {
		if (qdef.type === "score") answers[qid] = { type: "score", score: 0.85, confidence: 0.9, answer_confidence: 0.9 };
		else if (qdef.type === "choice") {
			const keys = Object.keys(qdef.criteria || {});
			const pick = keys[0] || "none";
			const probs = Object.fromEntries(keys.map((k, idx) => [k, idx === 0 ? 0.92 : 0.08 / Math.max(1, keys.length - 1)]));
			answers[qid] = { type: "choice", choice: pick, probabilities: probs, confidence: 0.92, answer_confidence: 0.92 };
		} else answers[qid] = { type: "noul", noul: 0.88, confidence: 0.88, answer_confidence: 0.88 };
	}
	process.send?.({ id: msg.id, ok: true, result: { answers } });
});
`;

function createFakeWorkerScript(): string {
	const dir = makeTempDir("laya-bridge-worker-");
	const scriptPath = join(dir, "fake-laya-worker.mjs");
	const protoUrl = JSON.stringify(
		pathToFileURL(resolveLayaWorkerScriptPath().replace("laya-local-worker.mjs", "laya-protocol.mjs")).href,
	);
	const header = `import { assembleRerankAnswers, buildRerankBatchInputs, detectRecallRerank } from ${protoUrl};\n`;
	writeFileSync(scriptPath, `${header}${FAKE_WORKER_BODY}`);
	return scriptPath;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for condition");
}

afterEach(async () => {
	while (bridges.length > 0) {
		const bridge = bridges.pop();
		if (bridge) await bridge.dispose();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("LocalLayaBridge HTTP loopback & worker lifecycle", () => {
	it("enforces Bearer auth and serves /v1/models without spawning the worker", async () => {
		const workerScriptPath = createFakeWorkerScript();
		const bridge = new LocalLayaBridge({
			modelDir: "/tmp/model-a",
			runtimeDir: "/tmp/runtime-a",
			modelId: "jev-laya-local-1",
			workerScriptPath,
			nodeBinary: process.execPath,
		});
		bridges.push(bridge);

		const endpoint = await bridge.getEndpoint();
		expect(endpoint.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
		expect(endpoint.apiKey).toHaveLength(64);
		expect(bridge.getRuntimeState()).toBe("ready-idle");
		expect(bridge.getWorkerPid()).toBeNull();

		const noAuth = await fetch(`${endpoint.baseUrl}/models`);
		expect(noAuth.status).toBe(401);

		const badAuth = await fetch(`${endpoint.baseUrl}/models`, {
			headers: { authorization: "Bearer wrong-token" },
		});
		expect(badAuth.status).toBe(401);

		const probe = await probeDecisionModel({
			baseUrl: endpoint.baseUrl,
			model: endpoint.modelId,
			apiKey: endpoint.apiKey,
			timeoutMs: 3_000,
		});
		expect(probe.ok).toBe(true);
		if (probe.ok) expect(probe.resolvedModel).toBe("jev-laya-local-1");
		expect(bridge.getRuntimeState()).toBe("ready-idle");
		expect(bridge.getWorkerPid()).toBeNull();
	});

	it("lazy-spawns worker and serves client.ts score normalization over /v1/systemone", async () => {
		const bridge = new LocalLayaBridge({
			modelDir: "/tmp/model-a",
			runtimeDir: "/tmp/runtime-a",
			modelId: "drone-laya-zh-en-v1",
			idleTimeoutMs: 5_000,
			workerScriptPath: createFakeWorkerScript(),
			nodeBinary: process.execPath,
		});
		bridges.push(bridge);

		const endpoint = await bridge.getEndpoint();
		expect(bridge.getWorkerPid()).toBeNull();

		const scoreOutcome = await askDecisionModel(
			{ baseUrl: endpoint.baseUrl, model: endpoint.modelId, apiKey: endpoint.apiKey, timeoutMs: 5_000 },
			DECISION_QUESTIONS["routine-screening.v1"],
			{
				state: { bot: "literature", routine: "daily", goal: "scan preprints" },
				questions: DECISION_QUESTIONS["routine-screening.v1"].questions,
			},
		);
		expect(scoreOutcome.ok).toBe(true);
		if (scoreOutcome.ok) {
			expect(scoreOutcome.verdicts.worth?.value).toBe(0.85);
			expect(scoreOutcome.verdicts.worth?.confidence).toBe(0.9);
			expect(scoreOutcome.resolvedModel).toBe("drone-laya-zh-en-v1");
		}
		expect(bridge.getRuntimeState()).toBe("running");
	});
});

describe("LocalLayaBridge recall-rerank & lifecycle", () => {
	it("unpacks recall-rerank.v1 c0..cN over /v1/system_one", async () => {
		const bridge = new LocalLayaBridge({
			modelDir: "/tmp/model-a",
			runtimeDir: "/tmp/runtime-a",
			modelId: "drone-laya-zh-en-v1",
			idleTimeoutMs: 5_000,
			workerScriptPath: createFakeWorkerScript(),
			nodeBinary: process.execPath,
		});
		bridges.push(bridge);
		const endpoint = await bridge.getEndpoint();

		const rerankResp = await fetch(`${endpoint.baseUrl}/system_one`, {
			method: "POST",
			headers: { authorization: `Bearer ${endpoint.apiKey}`, "content-type": "application/json" },
			body: JSON.stringify({
				state: {
					request: "DESeq2 normalization",
					candidates: "c0[deseq2.md]: DESeq2 median-of-ratios\nc1[other.md]: unrelated note",
				},
				questions: {
					c0: { type: "noul", instructions: "Is c0 relevant?" },
					c1: { type: "noul", instructions: "Is c1 relevant?" },
					c2: { type: "noul", instructions: "Is c2 relevant?" },
				},
			}),
		});
		expect(rerankResp.status).toBe(200);
		const rerankJson = (await rerankResp.json()) as { answers: Record<string, { noul: number }> };
		expect(rerankJson.answers.c0?.noul).toBe(0.91);
		expect(rerankJson.answers.c1?.noul).toBe(0.09);
		expect(rerankJson.answers.c2?.noul).toBe(0);
	});
});

describe("LocalLayaBridge worker idle exit & resource resolution", () => {
	it("exits worker on idle, auto-restarts on next request, and restarts on reconfigure", async () => {
		const bridge = new LocalLayaBridge({
			modelDir: "/tmp/model-a",
			runtimeDir: "/tmp/runtime-a",
			modelId: "drone-laya-zh-en-v1",
			idleTimeoutMs: 120,
			workerScriptPath: createFakeWorkerScript(),
			nodeBinary: process.execPath,
		});
		bridges.push(bridge);

		const firstWarmup = await bridge.testWarmup();
		expect(firstWarmup.ok).toBe(true);
		const firstPid = bridge.getWorkerPid();
		expect(firstPid).not.toBeNull();
		expect(bridge.getRuntimeState()).toBe("running");

		await waitFor(() => bridge.getRuntimeState() === "ready-idle" && bridge.getWorkerPid() === null);
		if (firstPid !== null) {
			await waitFor(() => !isPidAlive(firstPid));
			expect(isPidAlive(firstPid)).toBe(false);
		}

		const secondWarmup = await bridge.testWarmup();
		expect(secondWarmup.ok).toBe(true);
		expect(secondWarmup.model).toBe("drone-laya-zh-en-v1");
		const secondPid = bridge.getWorkerPid();
		expect(secondPid).not.toBeNull();
		expect(secondPid).not.toBe(firstPid);

		await bridge.reconfigure({ modelDir: "/tmp/model-b" });
		expect(bridge.getRuntimeState()).toBe("ready-idle");
		expect(bridge.getWorkerPid()).toBeNull();
	});

	it("resolves extraResources script path and bundled plugin-runtime Node binary", () => {
		const resDir = makeTempDir("laya-extra-res-");
		const workerDir = join(resDir, "laya-worker");
		mkdirSync(workerDir, { recursive: true });
		const packagedScript = join(workerDir, "laya-local-worker.mjs");
		writeFileSync(packagedScript, "// packaged worker");

		expect(resolveLayaWorkerScriptPath({ resourcesPath: resDir })).toBe(packagedScript);
		expect(resolveLayaWorkerScriptPath({ resourcesPath: makeTempDir("empty-res-") })).toContain(
			join("resources", "laya-worker", "laya-local-worker.mjs"),
		);

		const runtimeDir = join(resDir, "plugin-runtime");
		mkdirSync(runtimeDir, { recursive: true });
		const nodeBin = join(runtimeDir, process.platform === "win32" ? "node.exe" : "node");
		writeFileSync(nodeBin, "#!/bin/sh\nexit 0\n");
		if (process.platform !== "win32") chmodSync(nodeBin, 0o755);

		const resolved = resolveLayaWorkerRuntime({ resourcesPath: resDir, isPackaged: true });
		expect(resolved.execPath).toBe(nodeBin);
		expect(resolved.envOverrides).toEqual({});

		expect(() =>
			resolveLayaWorkerRuntime({ resourcesPath: makeTempDir("missing-node-"), isPackaged: true }),
		).toThrow(/plugin-runtime Node binary not found/);
	});
});

describe("LocalLayaBridge Host & Sec-Fetch-Site guards", () => {
	it("rejects spoofed Host and Sec-Fetch-Site: cross-site with 403 while allowing loopback Host", async () => {
		const bridge = new LocalLayaBridge({
			modelDir: "/tmp/model-a",
			runtimeDir: "/tmp/runtime-a",
			modelId: "jev-laya-local-1",
			workerScriptPath: createFakeWorkerScript(),
			nodeBinary: process.execPath,
		});
		bridges.push(bridge);

		const endpoint = await bridge.getEndpoint();
		const port = Number(new URL(endpoint.baseUrl).port);
		const sendRaw = (headers: Record<string, string>) =>
			new Promise<number>((resolve, reject) => {
				const req = httpRequest(
					{ host: "127.0.0.1", port, path: "/v1/models", method: "GET", headers },
					(res) => {
						res.resume();
						resolve(res.statusCode ?? 0);
					},
				);
				req.once("error", reject);
				req.end();
			});

		const auth = `Bearer ${endpoint.apiKey}`;
		expect(await sendRaw({ host: `evil.rebind:${port}`, authorization: auth })).toBe(403);
		expect(await sendRaw({ host: `127.0.0.1:${port + 1}`, authorization: auth })).toBe(403);
		expect(
			await sendRaw({ host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site", authorization: auth }),
		).toBe(403);
		expect(
			await sendRaw({ host: `127.0.0.1:${port}`, "sec-fetch-site": "Cross-Site", authorization: auth }),
		).toBe(403);
		expect(await sendRaw({ host: `127.0.0.1:${port}`, authorization: auth })).toBe(200);
		expect(
			await sendRaw({ host: `LocalHost:${port}`, "sec-fetch-site": "same-origin", authorization: auth }),
		).toBe(200);
	});

	it("rejects repeated Host lines, look-alike hosts and repeated or joined cross-site values", async () => {
		const bridge = new LocalLayaBridge({ modelDir: "/tmp/model-a", runtimeDir: "/tmp/runtime-a" });
		bridges.push(bridge);
		const endpoint = await bridge.getEndpoint();
		const port = Number(new URL(endpoint.baseUrl).port);
		const status = (lines: readonly string[]) =>
			new Promise<string>((resolve, reject) => {
				const head = [`GET /v1/models HTTP/1.1`, ...lines, `Authorization: Bearer ${endpoint.apiKey}`];
				const socket = connect(port, "127.0.0.1", () =>
					socket.end(`${head.join("\r\n")}\r\nConnection: close\r\n\r\n`),
				);
				let buf = "";
				socket.on("data", (d: Buffer) => {
					buf += d.toString("latin1");
				});
				socket.once("close", () => resolve(buf.slice(9, 12)));
				socket.once("error", reject);
			});
		const host = `Host: 127.0.0.1:${port}`;
		expect(await status([host, `Host: evil.rebind:${port}`])).toBe("403");
		expect(await status([`Host: evil.rebind:${port}`, host])).toBe("403");
		expect(await status([`Host: localhost.evil:${port}`])).toBe("403");
		expect(await status([`Host: 127.0.0.1.evil:${port}`])).toBe("403");
		expect(await status([`Host: [::1]:${port}`])).toBe("403");
		expect(await status([host, "Sec-Fetch-Site: same-origin", "Sec-Fetch-Site: cross-site"])).toBe("403");
		expect(await status([host, "Sec-Fetch-Site: none, CROSS-SITE"])).toBe("403");
		expect(await status([host, "Sec-Fetch-Site: none"])).toBe("200");
	});
});
