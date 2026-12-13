import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { dispatchChildBot } from "../src/runtime/child-runner.js";
import {
	findLiveDispatch,
	resetDispatchesForTests,
	stopDispatch,
} from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { listHandoffs } from "../src/store/handoffs.js";
import { readRunRecord } from "../src/store/runs.js";
import { makeBotAskParentTool, makeBotReportDoneTool } from "../src/tools/bot-receipt-tools.js";
import { makeHandoffReportTool } from "../src/tools/child-tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { makeSubagentControlTool } from "../src/tools/subagent-control.js";
import type { BotDefinition } from "../src/types.js";
import { createFakeHost } from "./fake-host.js";

const testState = { activeDirectory: "", previousAgentDirectory: undefined as string | undefined };

beforeEach(() => {
	resetDispatchesForTests();
	resetRuntimeStateForTests();
	testState.activeDirectory = mkdtempSync(join(tmpdir(), "pi-bots-dispatch-"));
	testState.previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = testState.activeDirectory;
});

afterEach(() => {
	resetDispatchesForTests();
	if (testState.previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = testState.previousAgentDirectory;
	rmSync(testState.activeDirectory, { recursive: true, force: true });
});

function bot(): BotDefinition {
	return {
		id: "scout",
		idDerived: false,
		name: "Scout",
		description: "Research helper",
		tools: ["read"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		schedule: [],
		enabled: true,
		prompt: "Scout instructions",
		sourceKind: "bundled",
		sourcePath: "/bots/scout.md",
		sha256: "abc",
		bundled: true,
		bundledVerified: true,
	};
}

const ACTIVITY_BRIEF = {
	goal: "Track child activity",
	scope: "One child session",
	acceptance: "Idle is marked stalled, live tools remain active",
	verify: "Read run state",
	report: "State and activity",
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function runContext(sessionId = "existing-session") {
	return {
		runId: "run-path",
		dispatchId: "dispatch-path",
		rootRunId: "root-path",
		sessionId,
		parentSessionId: "parent-path",
		botId: "scout",
		bot: bot(),
		callChain: ["main", "scout"],
		depth: 1,
		round: 1,
		effectivePermission: "ask" as const,
		parentHasUser: false,
		cwd: testState.activeDirectory,
		budget: {
			maxDepth: 2,
			maxTotalRuns: 10,
			maxParallelPerParent: 4,
			maxPairRounds: 4,
			maxTokens: 100_000,
		},
	};
}

it("registers unified bot_report and bot_reply without legacy receipt duplicates", async () => {
	const host = createFakeHost({
		cwd: testState.activeDirectory,
		sessionId: "writable-child",
	});
	getRuntimeState().runContexts.set("writable-child", runContext("writable-child"));
	piBots(host.pi);
	await host.emitHook("session_start", {});

	expect(host.tools.has("bot_report")).toBe(true);
	expect(host.tools.has("bot_reply")).toBe(true);
	expect(host.tools.has("bot_report_done")).toBe(false);
	expect(host.tools.has("bot_ask_parent")).toBe(false);
});

it("returns a bounded running handle without aborting the child at the wait limit", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-one" });
	let finishPrompt = () => undefined;
	let abortCalls = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({
			session: {
				sessionId: "child-one",
				sessionFile: join(testState.activeDirectory, "child.jsonl"),
				prompt: () =>
					new Promise<void>((resolve) => {
						finishPrompt = resolve;
					}),
				abort: async () => {
					abortCalls += 1;
					finishPrompt();
				},
			},
		});
	});

	const outcome = await dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: bot(),
		task: "long task",
		brief: {
			goal: "Run long task",
			scope: "Local",
			acceptance: "Handle remains live",
			verify: "Read run state",
			report: "Structured receipt",
		},
		waitMode: "bounded",
		waitMs: 2,
	});

	expect(outcome.state).toBe("running");
	expect(outcome.sessionId).toBe("child-one");
	expect(outcome.sessionFile).toContain("child.jsonl");
	expect(abortCalls).toBe(0);
	const live = findLiveDispatch({ runId: outcome.runId });
	if (!live) throw new Error("Expected the child to remain live after bounded wait.");
	await stopDispatch(live);
	expect(abortCalls).toBe(1);
	expect(listHandoffs({ runId: outcome.runId }, testState.activeDirectory)[0]?.outcome).toBe("cancelled");
});

it("marks an idle run stalled without aborting it", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-stall" });
	let idleAbortCalls = 0;
	const stateEvents: Array<Record<string, unknown>> = [];
	host.pi.events.on(BOT_EVENTS.runState, (payload) => stateEvents.push(payload as Record<string, unknown>));
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({
			session: {
				sessionId: "child-idle",
				prompt: () => new Promise<void>(() => undefined),
				abort: async () => {
					idleAbortCalls += 1;
				},
			},
		});
	});
	const idle = await dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: bot(),
		task: "idle",
		brief: ACTIVITY_BRIEF,
		waitMode: "async",
		stallAfterMs: 5,
	});
	await delay(20);
	expect(readRunRecord(idle.runId, testState.activeDirectory)?.stalledSince).toBeDefined();
	expect(stateEvents.some((event) => event.state === "queued" && event.v === 1)).toBe(true);
	expect(stateEvents.some((event) => event.state === "running" && event.runId === idle.runId)).toBe(true);
	expect(stateEvents.some((event) => event.stalledSince)).toBe(true);
	expect(idleAbortCalls).toBe(0);
	const idleLive = findLiveDispatch({ runId: idle.runId });
	if (!idleLive) throw new Error("Expected stalled dispatch to remain live.");
	await stopDispatch(idleLive);
});

it("does not stall or abort a live tool call", async () => {
	const activeHost = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-tool" });
	let listener: ((event: unknown) => void) | undefined;
	let toolAbortCalls = 0;
	activeHost.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({
			session: {
				sessionId: "child-tool",
				prompt: () => new Promise<void>(() => undefined),
				subscribe: (next: (event: unknown) => void) => {
					listener = next;
					return () => undefined;
				},
				abort: async () => {
					toolAbortCalls += 1;
				},
			},
		});
	});
	const active = await dispatchChildBot({
		pi: activeHost.pi,
		ctx: activeHost.ctx,
		targetBot: bot(),
		task: "tool",
		brief: ACTIVITY_BRIEF,
		waitMode: "async",
		stallAfterMs: 40,
	});
	listener?.({
		type: "tool_execution_start",
		toolCallId: "tool-long",
		toolName: "bash",
		args: { command: "work" },
	});
	await delay(70);
	const activeRecord = readRunRecord(active.runId, testState.activeDirectory);
	expect(activeRecord?.activeToolCall?.toolCallId).toBe("tool-long");
	expect(activeRecord?.stalledSince).toBeUndefined();
	expect(toolAbortCalls).toBe(0);
	const activeLive = findLiveDispatch({ runId: active.runId });
	if (!activeLive) throw new Error("Expected tool dispatch to remain live.");
	await stopDispatch(activeLive);
});

it("keeps a blocked child session and resumes it in place via subagent sessionId follow-up", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-two" });
	let promptCount = 0;
	let abortCalls = 0;
	let childSessionId = "";
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { runContext: { runId: string }; reply: (value: unknown) => void };
		childSessionId = "child-two";
		request.reply({
			session: {
				sessionId: childSessionId,
				sessionFile: join(testState.activeDirectory, "child-two.jsonl"),
				prompt: async () => {
					promptCount += 1;
					const childContext = {
						...host.ctx,
						sessionManager: { getSessionId: () => childSessionId },
					};
					const reportTool =
						promptCount === 1 ? makeBotAskParentTool(host.pi) : makeBotReportDoneTool(host.pi);
					const params =
						promptCount === 1
							? {
									blockingReason: "Credentials are unavailable",
									openQuestions: ["Can I use the mirror?"],
									summary: "Need source access",
								}
							: { outcome: "succeeded", verdict: "pass", summary: "Completed using the mirror" };
					await reportTool.execute("receipt", params, new AbortController().signal, undefined, childContext);
				},
				abort: async () => {
					abortCalls += 1;
				},
			},
		});
	});

	const blocked = await dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: bot(),
		task: "retrieve source",
		brief: ACTIVITY_BRIEF,
		waitMode: "bounded",
		waitMs: 1000,
	});
	expect(blocked.state).toBe("needs_input");
	const live = findLiveDispatch({ runId: blocked.runId });
	if (!live) throw new Error("Expected blocked child session to remain registered.");
	const subagentTool = makeSubagentTool(host.pi);
	await subagentTool.execute(
		"send",
		{ sessionId: childSessionId, task: "Use the mirror", sender: "parent" },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	const waited = await makeSubagentControlTool(host.pi).execute(
		"wait",
		{ action: "wait", runId: blocked.runId, waitMs: 1000 },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	const resumed = (waited.details as Array<Record<string, unknown>>)[0];
	expect(resumed).toMatchObject({ state: "finished", outcome: "succeeded", sessionId: childSessionId });
	expect(promptCount).toBe(2);
	expect(abortCalls).toBe(0);
	expect(readRunRecord(blocked.runId, testState.activeDirectory)?.sessionFile).toContain("child-two.jsonl");
});

it("rejects explicit runId/dispatchId/sessionId follow-up when no live child matches", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-missing" });
	const subagentTool = makeSubagentTool(host.pi);
	await expect(
		subagentTool.execute(
			"send-dead-run",
			{ runId: "run-nonexistent", bot: "worker", task: "Late follow-up" },
			new AbortController().signal,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/No live child session matched/i);
	await expect(
		subagentTool.execute(
			"send-dead-session",
			{ sessionId: "session-nonexistent", task: "Late follow-up" },
			new AbortController().signal,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/No live child session matched/i);
});

it("supports blocked structured receipts through the read-only child handoff tool", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-readonly" });
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({
			session: {
				sessionId: "child-readonly",
				prompt: async () => {
					const childContext = {
						...host.ctx,
						sessionManager: { getSessionId: () => "child-readonly" },
					};
					await makeHandoffReportTool(host.pi).execute(
						"handoff",
						{
							verdict: "blocked",
							summary: "Waiting for a decision",
							blockingReason: "Source access is unavailable",
							openQuestions: ["May I use the mirror?"],
						},
						new AbortController().signal,
						undefined,
						childContext,
					);
				},
			},
		});
	});
	const outcome = await dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: bot(),
		task: "retrieve a source",
		brief: {
			goal: "Retrieve a source",
			scope: "Read-only child",
			acceptance: "Source is accessible",
			verify: "Check source metadata",
			report: "Structured receipt",
		},
		waitMode: "bounded",
		waitMs: 1000,
	});
	const receipt = listHandoffs({ runId: outcome.runId }, testState.activeDirectory)[0];

	expect(outcome.state).toBe("needs_input");
	expect(receipt).toMatchObject({
		outcome: "blocked",
		reportSource: "child",
		blockingReason: "Source access is unavailable",
		openQuestions: ["May I use the mirror?"],
	});
});
