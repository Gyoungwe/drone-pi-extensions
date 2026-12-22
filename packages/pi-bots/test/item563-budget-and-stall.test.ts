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
import { checkDispatchGuards } from "../src/runtime/guards.js";
import { getOrCreateRootCounters, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i563-budget-"));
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

function createActivePlan(planId: string, projectDir: string, rootBudgetLimit = 2_000_000) {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const scheduler = new ResearchPlanScheduler({ db, projectDir });
		scheduler.createPlan({
			planId,
			swarmId: `swarm-${planId}`,
			title: `Plan ${planId}`,
			projectDir,
			rootBudgetLimit,
			tickets: [{ ticketId: "t1", kind: "task", title: "Task 1" }],
		});
	} finally {
		db.close();
	}
}

function mountMockSpawn(
	host: ReturnType<typeof createFakeHost>,
	onPrompt: (sessionId: string, emit: (event: unknown) => void) => Promise<void>,
) {
	const steers: string[] = [];
	const state = { aborted: false, spawnCount: 0 };
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		state.spawnCount += 1;
		const listeners = new Set<(e: unknown) => void>();
		const emit = (event: unknown) => {
			for (const fn of listeners) fn(event);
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
					state.aborted = true;
				},
				prompt: () => onPrompt(req.runContext.sessionId, emit),
				getLastAssistantText: () => "ok",
			},
		});
	});
	return { steers, state };
}

function readPlanUsed(planId: string): number | undefined {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return db.getPlan(planId)?.rootBudgetUsed;
	} finally {
		db.close();
	}
}

function emitCacheHeavyRun(emit: (event: unknown) => void) {
	const samples = [
		{ input: 6_000, output: 3_000, cacheWrite: 1_000, cacheRead: 800_000, totalTokens: 810_000 },
		{ input: 4_000, output: 2_000, cacheWrite: 0, cacheRead: 100_000, totalTokens: 106_000 },
		{ input: 500, output: 500, cacheWrite: 0, cacheRead: 0 },
	];
	for (const usage of samples) {
		emit({ type: "message_end", message: { role: "assistant", usage } });
	}
}

it("Item #563 Bug 2: sets raised defaults and supports DRONE_SWARM_MAX_TOKENS including 0 (unlimited)", () => {
	expect(DEFAULT_RUN_BUDGET.maxTokens).toBe(2_000_000);
	expect(DEFAULT_RUN_BUDGET.maxParallelPerParent).toBe(6);
	expect(DEFAULT_RUN_BUDGET.maxTotalRuns).toBe(24);
	expect(parseEnvMaxTokens("0")).toBe(0);
	expect(parseEnvMaxTokens("123456")).toBe(123456);
	expect(parseEnvMaxTokens("-5")).toBeUndefined();
	vi.stubEnv("DRONE_SWARM_MAX_TOKENS", "0");
	expect(resolveEffectiveRunBudget().maxTokens).toBe(0);
	expect(resolveEffectiveRunBudget({ maxTokens: 5000 }).maxTokens).toBe(5000);
	const target = buildEphemeralBotDefinition({
		ephemeralRole: { id: "g-target", name: "Target", brief: "work" },
		ctx: createFakeHost({ cwd: env.root, sessionId: "main-g" }).ctx,
	}).bot;
	expect(
		checkDispatchGuards({
			callerBotId: "main",
			targetBot: target,
			callChain: ["main"],
			depth: 1,
			totalRuns: 1,
			activeInParent: 0,
			pairRoundCount: 0,
			totalTokens: 99_999_999,
			budget: { ...DEFAULT_RUN_BUDGET, maxTokens: 0 },
		}),
	).toBeUndefined();
});

it("Item #563 Bug 2: excludes cacheRead from effective tokens and only falls back when components absent", () => {
	expect(
		computeEffectiveTokens({
			input: 4_000,
			output: 5_000,
			cacheWrite: 1_000,
			cacheRead: 800_000,
			totalTokens: 810_000,
		}),
	).toBe(10_000);
	expect(
		computeEffectiveTokens({
			input: 0,
			output: 0,
			cacheWrite: 0,
			cacheRead: 800_000,
			totalTokens: 800_000,
		}),
	).toBe(0);
	expect(computeEffectiveTokens({ totalTokens: 777 })).toBe(777);
});

it("Item #563 Bug 2: skips cacheRead, warns at 80%, syncs plans.sqlite, and refreshes on user turn", async () => {
	createActivePlan("plan-bud", env.root, 100_000);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-bud" });
	piBots(host.pi);
	const { steers, state } = mountMockSpawn(host, async (sessionId, emit) => {
		if (state.spawnCount === 1) {
			emitCacheHeavyRun(emit);
			await reportSuccess(host.pi, sessionId, "First run done");
			return;
		}
		await reportSuccess(host.pi, sessionId, "Second run after refresh");
	});
	const subagent = must(host.tools.get("subagent"), "subagent");
	const runArgs = (id: string) => ({
		ephemeralRole: { id, name: id, brief: "work", planId: "plan-bud" },
		task: `Run ${id}`,
		budget: { maxTokens: 20_000 },
		waitMode: "sync",
	});
	const res1 = await subagent.execute("c1", runArgs("worker-1"), undefined, undefined, host.ctx);
	expect((res1.details as { status: string }).status).toBe("completed");
	expect(steers.filter((m) => m.includes("[budget]"))).toHaveLength(1);
	expect(readPlanUsed("plan-bud")).toBe(17_000);
	const run1 = readRunRecord((res1.details as { runId: string }).runId, env.agentDir);
	expect(run1?.effectiveTokenUsage).toBe(17_000);
	expect(run1?.cacheReadTokens).toBe(900_000);
	const counters = getOrCreateRootCounters(must(run1?.rootRunId, "rootRunId"));
	counters.totalTokens = 25_000;
	counters.budgetExhausted = true;
	await host.emitHook("before_agent_start", { messageType: "user", prompt: "[subagent worker-1] done" });
	expect(counters.totalTokens).toBe(25_000);
	await host.emitHook("before_agent_start", { messageType: "user", prompt: "继续" });
	expect(counters.totalTokens).toBe(0);
	expect(counters.budgetExhausted).toBe(false);
	expect(readPlanUsed("plan-bud")).toBe(0);
	const res2 = await subagent.execute("c2", runArgs("worker-2"), undefined, undefined, host.ctx);
	expect((res2.details as { status: string }).status).toBe("completed");
});

it("Item #563 Bug 2: warns at 5 consecutive identical tool errors and aborts with StallDetected at 7", async () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-stall" });
	piBots(host.pi);
	const { steers, state } = mountMockSpawn(host, async (_sessionId, emit) => {
		for (let i = 1; i <= 7; i++) {
			emit({
				type: "tool_execution_end",
				toolCallId: `tc-${i}`,
				toolName: "bash",
				isError: true,
				result: { content: [{ type: "text", text: "command failed: missing file" }] },
			});
		}
	});
	const res = await must(host.tools.get("subagent")).execute(
		"stall-1",
		{
			ephemeralRole: { id: "looper", name: "Looper", brief: "work", capabilities: { exec: true } },
			task: "Loop",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(state.aborted).toBe(true);
	expect(steers.filter((m) => m.includes("[stall-guard]"))).toHaveLength(1);
	expect(res.isError).toBe(true);
	expect((res.details as { status: string }).status).toBe("failed");
	expect(JSON.stringify(res.content)).toMatch(/连续重复失败|空跑/);
});

it("Item #563 Bug 2: does not abort when DRONE_SWARM_MAX_TOKENS=0 (unlimited)", async () => {
	vi.stubEnv("DRONE_SWARM_MAX_TOKENS", "0");
	const host = createFakeHost({ cwd: env.root, sessionId: "main-unlim" });
	piBots(host.pi);
	const { state } = mountMockSpawn(host, async (sessionId, emit) => {
		emit({
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input: 5_000_000, output: 1_000_000, cacheWrite: 0, cacheRead: 0 },
			},
		});
		await reportSuccess(host.pi, sessionId, "Done unlimited");
	});
	const res = await must(host.tools.get("subagent")).execute(
		"u1",
		{
			ephemeralRole: { id: "big-job", name: "Big", brief: "work" },
			task: "Run big",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(state.aborted).toBe(false);
	expect((res.details as { status: string }).status).toBe("completed");
});
