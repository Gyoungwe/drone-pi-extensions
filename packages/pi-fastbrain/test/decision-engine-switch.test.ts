import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDecisionPoint } from "../src/decisions/decision-point.js";
import type { LocalLayaRuntime } from "../src/decisions/local-laya-runtime.js";
import {
	confidentAnswers,
	type FakeReply,
	type FakeRequest,
	loopbackOnlyFetch,
	startFakeDecisionService,
	TEST_KEY,
} from "./decision-fake-server.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function service(reply: (request: FakeRequest) => FakeReply) {
	const fake = await startFakeDecisionService(reply);
	closers.push(fake.close);
	return fake;
}

const ASK = { toolName: "bash", command: "make clean" };
const STATUS = {
	installed: true,
	runtimeReady: true,
	platformSupported: true,
	modelId: "drone-laya-zh-en-v1",
	modelSource: "builtin-hf" as const,
	modelDir: "/models/laya",
	diskBytes: 1,
	state: "ready-idle" as const,
};

/** Local engine stand-in whose loopback endpoint is a fake System One service. */
function stubLocalLaya(baseUrl: string): LocalLayaRuntime {
	const endpoint = { baseUrl, apiKey: "loopback-token", modelId: "drone-laya-zh-en-v1" };
	return {
		getStatus: vi.fn(async () => STATUS),
		install: vi.fn(async () => STATUS),
		cancel: vi.fn(async () => undefined),
		cancelInstall: vi.fn(async () => undefined),
		uninstall: vi.fn(async () => STATUS),
		importLocalModelDir: vi.fn(async () => STATUS),
		importLocalModel: vi.fn(async () => STATUS),
		onProgress: vi.fn(() => () => undefined),
		resolveActiveEndpoint: vi.fn(async () => endpoint),
		testConnection: vi.fn(async () => ({ ok: true, enabled: true, latencyMs: 1 })),
		getWorkerPid: vi.fn(() => null),
		dispose: vi.fn(async () => undefined),
	};
}

async function pointWith(cloudUrl: string, localUrl: string) {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-decisions-engine-"));
	const point = createDecisionPoint({
		agentDir: () => agentDir,
		baseUrl: cloudUrl,
		timeoutMs: 200,
		fetch: loopbackOnlyFetch,
		localLaya: stubLocalLaya(localUrl),
	});
	await point.saveSettings({ enabled: true, engine: "typesafe-cloud" });
	await point.setApiKey(TEST_KEY);
	return { agentDir, point };
}

describe("decision engine switch (T884 review)", () => {
	it("a paused cloud breaker does not pause the local Laya engine after switching", async () => {
		const cloud = await service(() => "hang");
		const local = await service((r) => ({ json: { answers: confidentAnswers(r.body.questions) } }));
		const { point } = await pointWith(cloud.baseUrl, local.baseUrl);
		for (let i = 0; i < 4; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(cloud.requests).toHaveLength(3);

		await point.saveSettings({ enabled: true, engine: "laya-local" });
		const decision = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(decision.source).toBe("model");
		expect(local.requests).toHaveLength(1);
		expect(local.requests[0]?.headers.authorization).toBe("Bearer loopback-token");
	});

	it("saveSettings cannot plant an unvalidated localModelDir; it may only clear it", async () => {
		const svc = await service((r) => ({ json: { answers: confidentAnswers(r.body.questions) } }));
		const { agentDir, point } = await pointWith(svc.baseUrl, svc.baseUrl);
		const view = await point.saveSettings({ enabled: true, localModelDir: "/tmp/not-validated" });
		expect(view.localModelDir).toBeNull();
		const stored = JSON.parse(readFileSync(join(agentDir, "pi-fastbrain", "decision-model.json"), "utf8"));
		expect(stored.localModelDir ?? null).toBeNull();
		expect((await point.saveSettings({ enabled: true, localModelDir: null })).localModelDir).toBeNull();
	});
});
