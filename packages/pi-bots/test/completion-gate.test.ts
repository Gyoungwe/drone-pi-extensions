import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import { runCompletionGate, saveChildReceipt } from "../src/runtime/completion-gate.js";
import {
	findLiveDispatch,
	recordDispatchActivity,
	registerLiveDispatch,
	resetDispatchesForTests,
	sendToDispatch,
} from "../src/runtime/dispatch-coordinator.js";
import { listHandoffs } from "../src/store/handoffs.js";
import { compareAndSetRunRecord, readRunRecord, upsertRunRecord } from "../src/store/runs.js";
import type { RunRecord } from "../src/types.js";
import { handoffSignaturePayload } from "../src/types-receipt.js";
import { createFakeHost } from "./fake-host.js";

const testState = { activeDirectory: "", previousAgentDirectory: undefined as string | undefined };

beforeEach(() => {
	resetDispatchesForTests();
	testState.activeDirectory = mkdtempSync(join(tmpdir(), "pi-bots-gate-"));
	testState.previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = testState.activeDirectory;
	mkdirSync(join(testState.activeDirectory, "pi-bots", "handoffs"), { recursive: true });
});

afterEach(() => {
	resetDispatchesForTests();
	if (testState.previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = testState.previousAgentDirectory;
	rmSync(testState.activeDirectory, { recursive: true, force: true });
});

function setup(prompt: (text: string) => Promise<void>) {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-session" });
	const record: RunRecord = {
		v: 1,
		runId: "run-gate",
		dispatchId: "dispatch-gate",
		rootRunId: "root-gate",
		parentSessionId: "parent-session",
		sessionId: "child-session",
		from: "main",
		to: "scout",
		depth: 1,
		round: 1,
		status: "running",
		state: "running",
		revision: 1,
		cwd: testState.activeDirectory,
		task: "Inspect",
		tokenUsage: 5,
		startedAt: new Date(Date.now() - 50).toISOString(),
		lastActivityAt: new Date().toISOString(),
	};
	upsertRunRecord(record, testState.activeDirectory);
	const live = {
		pi: host.pi,
		record,
		agentDir: testState.activeDirectory,
		stallAfterMs: 60_000,
		handle: {
			sessionId: record.sessionId,
			prompt,
			getLastAssistantText: () => "token=secret42 final output",
			getTokenUsage: () => 8,
		},
		resume: async () => undefined,
		stop: async () => undefined,
	};
	registerLiveDispatch(live);
	return { host, live };
}

it("settles the parent gate from a separately loaded readonly module", async () => {
	vi.resetModules();
	const child = await import("../src/runtime/completion-gate.js");
	const { host, live } = setup(async () => {
		await child.saveChildReceipt(host.pi, "child-session", {
			outcome: "succeeded",
			verdict: "pass",
			summary: "Verified",
		});
	});
	const receipt = await runCompletionGate(live, "Inspect");
	expect(live.record).toMatchObject({ state: "finished", outcome: "succeeded", handoffId: receipt?.id });
});

it("nudges once and accepts a structured report on the same child session", async () => {
	let calls = 0;
	const { host } = setup(async () => {
		calls += 1;
		if (calls === 2) {
			await saveChildReceipt(host.pi, "child-session", {
				outcome: "succeeded",
				verdict: "pass",
				summary: "Finished with a receipt",
				checksRun: [{ name: "typecheck", status: "passed" }],
			});
		}
	});
	const signingPayloads: unknown[] = [];
	const stateEvents: Array<Record<string, unknown>> = [];
	const settledEvents: Array<Record<string, unknown>> = [];
	host.pi.events.on(BOT_EVENTS.runState, (payload) => stateEvents.push(payload as Record<string, unknown>));
	host.pi.events.on(BOT_EVENTS.runSettled, (payload) =>
		settledEvents.push(payload as Record<string, unknown>),
	);
	host.pi.events.on(BOT_EVENTS.handoffSign, (raw) => {
		const request = raw as { payload: unknown; reply: (value: unknown) => void };
		signingPayloads.push(request.payload);
		request.reply({ signature: "signed", keyId: "test-key" });
	});
	const live = findLiveDispatch({ runId: "run-gate" });
	if (!live) throw new Error("Expected the live dispatch to be registered.");

	await runCompletionGate(live, "task prompt");

	expect(calls).toBe(2);
	const stored = listHandoffs({ runId: "run-gate" }, testState.activeDirectory)[0];
	if (!stored) throw new Error("Expected a stored v2 receipt.");
	expect(stored).toMatchObject({
		v: 2,
		outcome: "succeeded",
		reportSource: "child",
		signed: true,
		checksRun: [{ name: "typecheck", status: "passed" }],
	});
	expect(signingPayloads[0]).toEqual(handoffSignaturePayload(stored));
	expect(signingPayloads[0]).toMatchObject({
		outcome: "succeeded",
		reportSource: "child",
		checksRun: [{ name: "typecheck", status: "passed" }],
		sessionId: "child-session",
		dispatchId: "dispatch-gate",
	});
	expect(live.record.state).toBe("finished");
	expect(live.record.verdict).toBe("pass");
	expect(settledEvents[0]).toMatchObject({ state: "finished", status: "completed", verdict: "pass" });
	expect(Object.keys(settledEvents[0] ?? {})).toEqual(Object.keys(stateEvents.at(-1) ?? {}));
});

it("records stopped_without_report after one unsuccessful reminder with redacted tail output", async () => {
	let calls = 0;
	const { host } = setup(async () => {
		calls += 1;
	});
	const settledEvents: unknown[] = [];
	host.pi.events.on(BOT_EVENTS.runSettled, (payload) => settledEvents.push(payload));
	const run = findLiveDispatch({ runId: "run-gate" });
	if (!run) throw new Error("Expected the live dispatch to be registered.");

	await runCompletionGate(run, "task prompt");

	const receipt = listHandoffs({ runId: "run-gate" }, testState.activeDirectory)[0];
	expect(calls).toBe(2);
	expect(receipt).toMatchObject({
		outcome: "stopped_without_report",
		reportSource: "system",
		verdict: "issue",
	});
	expect(receipt?.evidence).toEqual([]);
	expect(receipt?.lastOutput).toContain("[redacted]");
	expect(receipt?.lastOutput).not.toContain("secret42");
	expect(run.record.status).toBe("failed");
	expect(settledEvents).toHaveLength(1);
	expect(settledEvents[0]).toMatchObject({ state: "finished", outcome: "stopped_without_report" });
});

it("records a provider exception as failed without prompting again", async () => {
	let calls = 0;
	setup(async () => {
		calls += 1;
		throw new TypeError("provider timed out");
	});
	const run = findLiveDispatch({ runId: "run-gate" });
	if (!run) throw new Error("Expected the live dispatch to be registered.");

	await runCompletionGate(run, "task prompt");

	expect(calls).toBe(1);
	expect(listHandoffs({ runId: "run-gate" }, testState.activeDirectory)[0]).toMatchObject({
		outcome: "failed",
		reportSource: "system",
		blockingReason: "TypeError",
	});
});

it("does not let an old child receipt settle a newer run revision", async () => {
	const { host, live } = setup(async () => undefined);
	const settledEvents: unknown[] = [];
	host.pi.events.on(BOT_EVENTS.runSettled, (payload) => settledEvents.push(payload));
	host.pi.events.on(BOT_EVENTS.handoffSign, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		const next = { ...live.record, revision: 2, state: "running" as const };
		if (!compareAndSetRunRecord(live.record.runId, live.record.revision, next, testState.activeDirectory)) {
			throw new Error("Unable to simulate a concurrent continuation.");
		}
		live.record = next;
		request.reply({});
	});
	await expect(
		saveChildReceipt(host.pi, "child-session", {
			outcome: "succeeded",
			verdict: "pass",
			summary: "Stale result",
		}),
	).rejects.toThrow(/revision changed/i);
	expect(readRunRecord(live.record.runId, testState.activeDirectory)).toMatchObject({
		state: "running",
		revision: 2,
	});
	expect(listHandoffs({ runId: "run-gate" }, testState.activeDirectory)).toEqual([]);
	expect(settledEvents).toHaveLength(0);
});

it("keeps only the first concurrent receipt for one run revision", async () => {
	const { host, live } = setup(async () => undefined);
	host.pi.events.on(BOT_EVENTS.handoffSign, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({ signature: "signed", keyId: "test-key" });
	});
	const inputs = ["First receipt", "Second receipt"].map((summary) =>
		saveChildReceipt(host.pi, "child-session", {
			outcome: "succeeded",
			verdict: "pass",
			summary,
		}),
	);
	const results = await Promise.allSettled(inputs);

	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
	expect(listHandoffs({ runId: live.record.runId }, testState.activeDirectory)).toHaveLength(1);
	expect(live.record.state).toBe("finished");
});

it("resumes the same session after a blocked report and records activity without stopping tools", async () => {
	let resumeCalls = 0;
	const { live } = setup(async () => undefined);
	live.record = { ...live.record, state: "needs_input", outcome: "blocked", revision: 2 };
	upsertRunRecord(live.record, testState.activeDirectory);
	live.resume = async () => {
		resumeCalls += 1;
	};
	const resumed = await sendToDispatch(live, "Use the alternate source", "parent");
	let abortCalls = 0;
	live.handle.abort = async () => {
		abortCalls += 1;
	};
	await recordDispatchActivity(live, {
		lastActivityAt: new Date().toISOString(),
		activeToolCall: { toolCallId: "tool-1", toolName: "bash", startedAt: new Date().toISOString() },
	});
	await new Promise((resolve) => setTimeout(resolve, 10));

	expect(resumed?.state).toBe("running");
	expect(resumeCalls).toBe(1);
	expect(live.record.activeToolCall?.toolName).toBe("bash");
	expect(abortCalls).toBe(0);
});

it("requires a fresh receipt after continuing a blocked child session", async () => {
	let promptCalls = 0;
	const { host, live } = setup(async () => {
		promptCalls += 1;
	});
	await saveChildReceipt(host.pi, "child-session", {
		outcome: "blocked",
		verdict: "blocked",
		summary: "Waiting for a decision",
		blockingReason: "Need an alternate source",
	});
	const resumed = await sendToDispatch(live, "Use the mirror", "parent");
	expect(resumed?.state).toBe("running");
	expect(resumed?.verdict).toBeUndefined();

	await runCompletionGate(live, "Continue with the mirror");

	expect(promptCalls).toBe(2);
	expect(
		listHandoffs({ runId: "run-gate" }, testState.activeDirectory).map((record) => record.outcome),
	).toEqual(["stopped_without_report", "blocked"]);
	expect(live.record.state).toBe("finished");
});
