import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import {
	computeEffectiveTokens,
	parseEnvMaxTokens,
	resolveEffectiveRunBudget,
} from "../src/runtime/budget-guard.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getOrCreateRootCounters, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readHandoff } from "../src/store/handoffs.js";
import { readRunRecord, upsertRunRecord } from "../src/store/runs.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createEphemeralMemberSync } from "../src/swarm/swarm-board-db.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import type { RunRecord } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i563-rev-"));
	env.agentDir = join(env.root, "agent");
	mkdirSync(join(env.agentDir, "agents"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", env.agentDir);
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	vi.unstubAllEnvs();
	rmSync(env.root, { recursive: true, force: true });
});

function createActivePlan(planId: string, rootBudgetLimit = 2_000_000) {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const scheduler = new ResearchPlanScheduler({ db, projectDir: env.root });
		scheduler.createPlan({
			planId,
			swarmId: `swarm-${planId}`,
			title: `Plan ${planId}`,
			projectDir: env.root,
			rootBudgetLimit,
			tickets: [{ ticketId: "t1", kind: "task", title: "Task 1" }],
		});
	} finally {
		db.close();
	}
}

function readMember(planId: string, memberId: string) {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return db.getMember(planId, memberId);
	} finally {
		db.close();
	}
}

function readPlanUsed(planId: string): number | undefined {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return db.getPlan(planId)?.rootBudgetUsed;
	} finally {
		db.close();
	}
}

function makeTerminalRun(
	overrides: Partial<RunRecord> & Pick<RunRecord, "runId" | "sessionId" | "to">,
): RunRecord {
	const nowIso = new Date().toISOString();
	return {
		v: 1,
		rootRunId: "root-default",
		from: "main",
		depth: 1,
		round: 1,
		status: "completed",
		state: "finished",
		outcome: "succeeded",
		revision: 2,
		cwd: env.root,
		task: "task",
		tokenUsage: 100,
		startedAt: nowIso,
		finishedAt: nowIso,
		...overrides,
	};
}

it("Item #563 review: clamps child budget overrides to parentBudget and rejects invalid env inputs", () => {
	for (const bad of ["", "  ", "-1", "1.5", "NaN", "abc", "99999999999999999999999"]) {
		expect(parseEnvMaxTokens(bad)).toBeUndefined();
	}
	expect(computeEffectiveTokens({ input: -5, output: Number.NaN, totalTokens: 42 })).toBe(42);
	expect(computeEffectiveTokens({ input: 100, output: -5, cacheRead: 999, totalTokens: 1099 })).toBe(100);
	const parent = {
		maxDepth: 3,
		maxTotalRuns: 10,
		maxParallelPerParent: 4,
		maxPairRounds: 2,
		maxTokens: 100_000,
	};
	expect(
		resolveEffectiveRunBudget(
			{ maxDepth: 99, maxTotalRuns: 999, maxParallelPerParent: 99, maxPairRounds: 99, maxTokens: 0 },
			parent,
		),
	).toEqual(parent);
	expect(resolveEffectiveRunBudget({ maxTokens: 500_000 }, parent).maxTokens).toBe(100_000);
	expect(resolveEffectiveRunBudget({ maxDepth: 2, maxTokens: 40_000 }, parent)).toEqual({
		...parent,
		maxDepth: 2,
		maxTokens: 40_000,
	});
	expect(resolveEffectiveRunBudget({ maxTokens: 50_000 }, { ...parent, maxTokens: 0 }).maxTokens).toBe(
		50_000,
	);
});

it("Item #563 review: resets stall streak on success and persists StallDetected during AUTO_NUDGE", async () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-nudge-stall" });
	piBots(host.pi);
	const steers: string[] = [];
	let aborted = false;
	let promptCalls = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		const listeners = new Set<(e: unknown) => void>();
		const emit = (e: unknown) => {
			for (const fn of listeners) fn(e);
		};
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				subscribe: (fn: (e: unknown) => void) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				steer: async (msg: string) => {
					steers.push(msg);
				},
				abort: async () => {
					aborted = true;
				},
				prompt: async () => {
					promptCalls += 1;
					const range = promptCalls === 1 ? [1, 2, 3, 4] : [5, 6, 7];
					if (promptCalls === 1) {
						for (const i of range)
							emit({ type: "tool_execution_end", toolName: "bash", isError: true, result: `e${i}` });
						emit({ type: "tool_execution_end", toolName: "read", isError: false, result: "ok" });
					}
					for (const _i of range)
						emit({ type: "tool_execution_end", toolName: "bash", isError: true, result: "err" });
				},
				getLastAssistantText: () => "ok",
			},
		});
	});
	const res = await must(host.tools.get("subagent")).execute(
		"stall-nudge",
		{
			ephemeralRole: { id: "nudge-looper", name: "Nudge", brief: "work", capabilities: { exec: true } },
			task: "Run",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(promptCalls).toBe(2);
	expect(aborted).toBe(true);
	expect(steers.filter((m) => m.includes("[stall-guard]"))).toHaveLength(1);
	const handoffId = must((res.details as { handoffId?: string }).handoffId, "handoffId");
	expect(readHandoff(handoffId, env.agentDir)?.blockingReason).toBe("StallDetected");
});

it("Item #563 review: updateUsage accounts getUsageRecord effective tokens without cacheRead and syncs SQLite", async () => {
	createActivePlan("plan-rec-usage", 100_000);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-rec-usage" });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: () => reportSuccess(host.pi, req.runContext.sessionId, "Done"),
				getTokenUsage: () => 903_500,
				getUsageRecord: () => ({
					provider: "anthropic",
					model: "claude",
					usage: {
						input: 2_000,
						output: 1_000,
						cacheWrite: 500,
						cacheRead: 900_000,
						totalTokens: 903_500,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
					},
				}),
				getLastAssistantText: () => "ok",
			},
		});
	});
	const res = await must(host.tools.get("subagent")).execute(
		"u-rec",
		{
			ephemeralRole: { id: "rec-worker", name: "Rec", brief: "work", planId: "plan-rec-usage" },
			task: "Compute",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	const run = readRunRecord((res.details as { runId: string }).runId, env.agentDir);
	expect(run?.effectiveTokenUsage).toBe(3_500);
	expect(run?.cacheReadTokens).toBe(900_000);
	expect(getOrCreateRootCounters(must(run?.rootRunId, "rootRunId")).totalTokens).toBe(3_500);
	expect(readPlanUsed("plan-rec-usage")).toBe(3_500);
});

it("Item #563 review: refreshes restored exhausted root run on next user turn after guard rejection", async () => {
	createActivePlan("plan-restore", 2_000_000);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-restore" });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: () => reportSuccess(host.pi, req.runContext.sessionId, "Done"),
				getLastAssistantText: () => "ok",
			},
		});
	});
	const runWith = (id: string) =>
		must(host.tools.get("subagent")).execute(
			id,
			{
				ephemeralRole: { id, name: id, brief: "work", planId: "plan-restore" },
				task: "Work",
				waitMode: "sync",
			},
			undefined,
			undefined,
			host.ctx,
		);
	const seed = await runWith("seed-bot");
	const rootRunId = must(readRunRecord((seed.details as { runId: string }).runId, env.agentDir)?.rootRunId);
	upsertRunRecord(
		makeTerminalRun({
			runId: "run-heavy",
			rootRunId,
			sessionId: "sess-heavy",
			planId: "plan-restore",
			to: "prev-bot",
			tokenUsage: 2_500_000,
			effectiveTokenUsage: 2_100_000,
		}),
		env.agentDir,
	);
	resetRuntimeStateForTests();
	piBots(host.pi);
	await expect(runWith("blocked-bot")).rejects.toThrow(/Token budget exceeded/i);
	await host.emitHook("before_agent_start", {
		messageType: "user",
		prompt: "  [subagent blocked-bot] ignore",
	});
	expect(getOrCreateRootCounters(rootRunId).totalTokens).toBe(2_100_000);
	await host.emitHook("before_agent_start", { messageType: "user", prompt: "继续执行" });
	expect(getOrCreateRootCounters(rootRunId).totalTokens).toBe(0);
	expect(readPlanUsed("plan-restore")).toBe(0);
	expect(((await runWith("fresh-bot")).details as { status: string }).status).toBe("completed");
});

it("Item #563 review: binds childSessionId on start so stale async round 1 cannot overwrite round 2", async () => {
	createActivePlan("plan-multi");
	const host = createFakeHost({ cwd: env.root, sessionId: "main-multi" });
	const gates: Array<() => void> = [];
	let spawns = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		const round = ++spawns;
		const gate = new Promise<void>((resolve) => {
			gates.push(resolve);
		});
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					await gate;
					if (round === 1) throw new Error("round 1 failed late");
				},
				getLastAssistantText: () => `round-${round}`,
			},
		});
	});
	const subagent = makeSubagentTool(host.pi, {
		ephemeralMemberSync: createEphemeralMemberSync(env.agentDir),
	});
	const launch = (id: string, task: string) =>
		subagent.execute(
			id,
			{
				ephemeralRole: { id: "reuse-bot", name: "Reuse", brief: "work", planId: "plan-multi" },
				task,
				waitMode: "async",
			},
			undefined,
			undefined,
			host.ctx,
		);
	const r1 = await launch("m1", "Round 1");
	const sess1 = (r1.details as { sessionId: string }).sessionId;
	expect(readMember("plan-multi", "reuse-bot")?.childSessionId).toBe(sess1);
	const r2 = await launch("m2", "Round 2");
	expect((r2.details as { sessionId: string }).sessionId).not.toBe(sess1);
	gates[0]?.();
	await new Promise((r) => setTimeout(r, 30));
	expect(readMember("plan-multi", "reuse-bot")?.status).toBe("working");
	gates[1]?.();
	await vi.waitFor(() => expect(readMember("plan-multi", "reuse-bot")?.status).toBe("failed"));
});

it("Item #563 review: reconcileStaleWorkingMembers isolates planId, ignores prior rounds, and releases failed tickets", async () => {
	createActivePlan("plan-a");
	createActivePlan("plan-b");
	const oldIso = new Date(Date.now() - 30_000).toISOString();
	const nowIso = new Date().toISOString();
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const base = {
			memberId: "shared-bot",
			displayName: "Shared",
			roleSummary: "r",
			brief: "b",
			ephemeral: true,
			status: "working" as const,
			capabilities: { exec: true, egress: false },
			updatedAt: nowIso,
		};
		db.putMember("plan-a", { ...base, spawnedAt: oldIso });
		db.putMember("plan-b", { ...base, spawnedAt: nowIso, childSessionId: "sess-b", currentTicketId: "t1" });
		db.transaction((tx) => {
			const t1 = tx.getTicket("plan-b", "t1");
			if (t1) tx.putTicket({ ...t1, status: "claimed", claimedBy: "shared-bot", attemptId: "att-1" });
		});
	} finally {
		db.close();
	}
	upsertRunRecord(
		makeTerminalRun({
			runId: "run-a-old",
			sessionId: "sess-a-old",
			planId: "plan-a",
			to: "shared-bot",
			startedAt: oldIso,
			finishedAt: oldIso,
		}),
		env.agentDir,
	);
	upsertRunRecord(
		makeTerminalRun({
			runId: "run-b-fail",
			sessionId: "sess-b",
			planId: "plan-b",
			to: "shared-bot",
			status: "failed",
			outcome: "failed",
			summary: "boom",
		}),
		env.agentDir,
	);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-iso" });
	const planTool = makeResearchPlanTool(host.pi, { agentDir: env.agentDir });
	await planTool.execute("st-a", { action: "status", planId: "plan-a" }, undefined, undefined, host.ctx);
	expect(readMember("plan-a", "shared-bot")?.status).toBe("working");
	await planTool.execute("st-b", { action: "status", planId: "plan-b" }, undefined, undefined, host.ctx);
	expect(readMember("plan-b", "shared-bot")?.status).toBe("failed");
	const verifyDb = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(verifyDb.getTicket("plan-b", "t1")?.status).toBe("failed");
	} finally {
		verifyDb.close();
	}
});
