import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseSwarmCommandArgs } from "../src/commands/swarm.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { DEFAULT_BUDGET_EXTENSION_TOKENS, extendRootBudget } from "../src/runtime/budget-guard.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getOrCreateRootCounters, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import { createFakeHost, type FakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i580-w1a-soft-"));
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

function mountSoftLimitSpawn(
	host: FakeHost,
	tokens: { input: number; output?: number },
	opts?: { steers?: string[]; onAbort?: () => void },
) {
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		const listeners = new Set<(e: unknown) => void>();
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				subscribe: (fn: (e: unknown) => void) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				steer: async (msg: string) => {
					opts?.steers?.push(msg);
				},
				abort: async () => {
					opts?.onAbort?.();
				},
				prompt: async () => {
					for (const fn of listeners) {
						fn({ type: "message_end", message: { role: "assistant", usage: tokens } });
					}
					await reportSuccess(host.pi, req.runContext.sessionId, "Finished gracefully");
				},
				getLastAssistantText: () => "Finished gracefully",
			},
		});
	});
}

it("Req 4: refreshes totalTokens/totalRuns/pairRounds on pi-bots:session.compacted/v1 and supports soft-limit +2m extension", async () => {
	expect(parseSwarmCommandArgs("budget +2m")).toEqual({
		kind: "budget",
		deltaTokens: DEFAULT_BUDGET_EXTENSION_TOKENS,
	});
	expect(parseSwarmCommandArgs("budget +500k plan-x")).toEqual({
		kind: "budget",
		deltaTokens: 500_000,
		planId: "plan-x",
	});
	const host = createFakeHost({ cwd: env.root, sessionId: "main-soft" });
	piBots(host.pi);
	const softLimitEvents: unknown[] = [];
	const steers: string[] = [];
	let aborted = false;
	host.pi.events.on(BOT_EVENTS.budgetSoftLimit, (ev) => softLimitEvents.push(ev));
	mountSoftLimitSpawn(
		host,
		{ input: 25_000, output: 5_000 },
		{
			steers,
			onAbort: () => {
				aborted = true;
			},
		},
	);

	const subagent = must(host.tools.get("subagent"), "subagent");
	const dispatch = (id: string) =>
		subagent.execute(
			id,
			{
				ephemeralRole: { id, name: id, brief: "work" },
				task: `Run ${id}`,
				budget: { maxTokens: 20_000 },
				waitMode: "sync",
			},
			undefined,
			undefined,
			host.ctx,
		);
	const res1 = await dispatch("w-soft-1");
	expect(aborted).toBe(false);
	expect((res1.details as { status: string }).status).toBe("completed");
	expect(softLimitEvents).toHaveLength(1);
	expect(steers.some((m) => m.includes("/swarm budget +2m"))).toBe(true);

	const rootRunId = must(readRunRecord((res1.details as { runId: string }).runId, env.agentDir)?.rootRunId);
	const counters = getOrCreateRootCounters(rootRunId);
	counters.totalRuns = 24;
	counters.pairRounds.set("main->w-soft-2", 2);
	await expect(dispatch("w-soft-2")).rejects.toThrow(
		/\/swarm budget \+2m|Rework round limit|Root run limit/i,
	);

	host.pi.events.emit(BOT_EVENTS.sessionCompacted, { sessionId: "main-soft", cwd: env.root });
	expect(counters).toMatchObject({ totalTokens: 0, totalRuns: 0, lifetimeTokens: 30_000, lifetimeRuns: 24 });
	expect(counters.pairRounds.size).toBe(0);

	await dispatch("w-soft-3");
	expect(
		extendRootBudget("main-soft", DEFAULT_BUDGET_EXTENSION_TOKENS, { agentDir: env.agentDir }).deltaTokens,
	).toBe(2_000_000);
	expect(((await dispatch("w-soft-4")).details as { status: string }).status).toBe("completed");
});

it("Req 4: supports /swarm budget +2m command and structured budgetExtensionRequest hook", async () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-cmd-bud" });
	piBots(host.pi);
	const swarmCmd = must(host.commands.get("swarm"), "swarm command");
	await swarmCmd.handler("budget +2m", host.ctx);
	expect(host.notifications.some((n) => n.text.includes("+2,000,000 tokens"))).toBe(true);

	const hostHook = createFakeHost({ cwd: env.root, sessionId: "main-hook-bud" });
	piBots(hostHook.pi);
	let extHookCalls = 0;
	hostHook.pi.events.on(BOT_EVENTS.budgetExtensionRequest, (raw) => {
		const req = raw as { reply: (v: unknown) => void };
		extHookCalls += 1;
		req.reply({ approved: true, deltaTokens: 2_000_000 });
	});
	mountSoftLimitSpawn(hostHook, { input: 25_000 });
	const subagent = must(hostHook.tools.get("subagent"), "subagent");
	await subagent.execute(
		"hk-1",
		{
			ephemeralRole: { id: "hk-w1", name: "HK1", brief: "work" },
			task: "Run 1",
			budget: { maxTokens: 20_000 },
			waitMode: "sync",
		},
		undefined,
		undefined,
		hostHook.ctx,
	);
	const res2 = await subagent.execute(
		"hk-2",
		{
			ephemeralRole: { id: "hk-w2", name: "HK2", brief: "work" },
			task: "Run 2",
			budget: { maxTokens: 20_000 },
			waitMode: "sync",
		},
		undefined,
		undefined,
		hostHook.ctx,
	);
	expect(extHookCalls).toBe(1);
	expect((res2.details as { status: string }).status).toBe("completed");
});
