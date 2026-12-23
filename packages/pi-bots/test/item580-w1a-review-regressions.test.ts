import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseSwarmCommandArgs } from "../src/commands/swarm.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import {
	extendRootBudget,
	MAX_BUDGET_EXTENSION_TOKENS,
	maybeRequestBudgetExtension,
	refreshRootBudgetForSession,
} from "../src/runtime/budget-guard.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { prepareDispatch } from "../src/runtime/dispatch-plan.js";
import {
	deleteChildRuntimeContext,
	getOrCreateRootCounters,
	getRuntimeState,
	resetRuntimeStateForTests,
} from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const NOW_MS = Date.parse("2026-12-23T12:30:00.000Z");
const BACKENDS: readonly PlanDbBackendKind[] = ["sqlite", "jsonl"];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i580-w1a-rev-"));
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

async function withDb<T>(backend: PlanDbBackendKind, tag: string, fn: (db: PlanDb) => Promise<T> | T) {
	const db = openPlanDb({ dataDir: join(env.root, `db-${backend}-${tag}`), backend });
	try {
		return await fn(db);
	} finally {
		db.close();
	}
}

function writeStaticBot(botId: string) {
	writeFileSync(
		join(env.agentDir, "agents", `${botId}.md`),
		`---\nid: ${botId}\nname: ${botId}\ndescription: Worker ${botId}\ntools: read, write, bash\npermission: full\ncapabilities:\n  exec: true\n  egress: true\n---\nYou are ${botId}.\n`,
		"utf8",
	);
}

function makeChildRunCtx(
	sessionId: string,
	botId: string,
	opts?: { rootRunId?: string; tainted?: boolean; maxTokens?: number },
): RunContext {
	const built = buildEphemeralBotDefinition({
		ephemeralRole: { id: botId, name: botId, brief: "work", capabilities: { exec: true, egress: true } },
		ctx: createFakeHost({ cwd: env.root, sessionId: "main-root" }).ctx,
	});
	return {
		runId: `run-${botId}`,
		dispatchId: `disp-${botId}`,
		rootRunId: opts?.rootRunId ?? "root-shared",
		sessionId,
		parentSessionId: "main-root",
		botId,
		bot: { ...built.bot, calls: "*" },
		callChain: ["main", botId],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: false,
		cwd: env.root,
		budget: { ...DEFAULT_RUN_BUDGET, maxTokens: opts?.maxTokens ?? 20_000 },
		...(opts?.tainted ? { tainted: true, taintSources: ["web_fetch"] } : {}),
	};
}

it("Fix 1: blocks child/read-only/tainted budget extension, enforces delta bounds, and prevents child rootRunIds leak", async () => {
	const rootHost = createFakeHost({ cwd: env.root, sessionId: "main-root" });
	const childHost = createFakeHost({ cwd: env.root, sessionId: "sess-child-1" });
	const childCtx = makeChildRunCtx("sess-child-1", "w-child", { rootRunId: "root-sec" });
	getRuntimeState().runContexts.set("sess-child-1", childCtx);
	getRuntimeState().sessionIdentities.set("sess-ro", { botId: "review", isChild: false });

	// Reject child, read-only, fractional, negative, and oversized extensions.
	expect(() => extendRootBudget("sess-child-1", 100_000)).toThrow(/Blocked.*child/i);
	expect(() => extendRootBudget("sess-ro", 100_000)).toThrow(/Blocked.*read-only/i);
	expect(() => extendRootBudget("main-root", 0.5)).toThrow(/positive integer/i);
	expect(() => extendRootBudget("main-root", -1000)).toThrow(/positive integer/i);
	expect(() => extendRootBudget("main-root", MAX_BUDGET_EXTENSION_TOKENS + 1)).toThrow(/positive integer/i);
	expect(parseSwarmCommandArgs("budget +25m")).toEqual({ kind: "budget", rawArg: "+25m" });
	expect(parseSwarmCommandArgs("budget +20m")).toEqual({ kind: "budget", deltaTokens: 20_000_000 });

	// maybeRequestBudgetExtension fails closed for child/read-only without emitting event.
	let hookCalls = 0;
	rootHost.pi.events.on(BOT_EVENTS.budgetExtensionRequest, (raw) => {
		hookCalls += 1;
		(raw as { reply: (v: unknown) => void }).reply({ approved: true, deltaTokens: 1_000_000 });
	});
	expect(
		await maybeRequestBudgetExtension({
			pi: rootHost.pi,
			sessionId: "sess-child-1",
			rootRunId: "root-sec",
			usedTokens: 25_000,
			limitTokens: 20_000,
		}),
	).toBe(false);
	expect(hookCalls).toBe(0);

	// Child dispatching grandchild must NOT register childSessionId in rootRunIdsBySession.
	const target = buildEphemeralBotDefinition({
		ephemeralRole: { id: "grand", name: "Grand", brief: "work" },
		ctx: rootHost.ctx,
	}).bot;
	prepareDispatch({ pi: childHost.pi, ctx: childHost.ctx, targetBot: target, task: "grand work" });
	const counters = getOrCreateRootCounters("root-sec");
	counters.totalTokens = 15_000;
	deleteChildRuntimeContext("sess-child-1");
	expect(refreshRootBudgetForSession("sess-child-1", env.root, env.agentDir)).toBe(false);
	expect(counters.totalTokens).toBe(15_000);
});

it("Fix 2: counts budget extensions exactly once across prepareDispatch, accountAssistantUsage, and depth-2 children", async () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-once" });
	piBots(host.pi);
	extendRootBudget("main-once", 10_000, { agentDir: env.agentDir });

	const softEvents: Array<{ usedTokens: number; limitTokens: number }> = [];
	host.pi.events.on(BOT_EVENTS.budgetSoftLimit, (ev) => {
		softEvents.push(ev as { usedTokens: number; limitTokens: number });
	});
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
				prompt: async () => {
					// Base 20_000 + extension 10_000 = 30_000 (NOT 40_000 double-counted!).
					for (const fn of listeners) {
						fn({ type: "message_end", message: { role: "assistant", usage: { input: 31_000 } } });
					}
					await reportSuccess(host.pi, req.runContext.sessionId, "done");
				},
				getLastAssistantText: () => "done",
			},
		});
	});
	const subagent = must(host.tools.get("subagent"), "subagent");
	const res = await subagent.execute(
		"once-1",
		{
			ephemeralRole: { id: "w-once", name: "W", brief: "work" },
			task: "Run",
			budget: { maxTokens: 20_000 },
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(softEvents).toHaveLength(1);
	expect(softEvents[0]).toMatchObject({ usedTokens: 31_000, limitTokens: 30_000 });
	const runRec = must(readRunRecord((res.details as { runId: string }).runId, env.agentDir));
	expect(getOrCreateRootCounters(runRec.rootRunId).budgetExtensionTokens).toBe(10_000);
});

it.each(BACKENDS)(
	"(%s) Fix 3: prevents sibling reservation theft in submitArtifact and releases reservations across review, freeze, and invalidation",
	async (backend) => {
		await withDb(backend, "res-consistency", async (db) => {
			const sch = new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS });
			sch.createPlan({
				planId: "p-res",
				swarmId: "s-res",
				title: "Reservation consistency",
				rootBudgetLimit: 100_000,
				tickets: [
					{ ticketId: "T1", kind: "task", title: "Step 1" },
					{ ticketId: "T2", kind: "task", title: "Step 2" },
					{ ticketId: "T3", kind: "param_card", title: "Card" },
					{ ticketId: "T4", kind: "task", title: "Downstream", deps: ["T1"] },
				],
			});
			sch.claimTicket("p-res", "T1", "w1", "a1", 20_000);
			sch.claimTicket("p-res", "T2", "w2", "a2", 30_000);
			sch.claimTicket("p-res", "T3", "w3", "a3", 10_000);
			expect(db.getPlan("p-res")?.rootBudgetReserved).toBe(60_000);

			// Passing inflated budgetReserved on T1 must NOT wipe T2/T3 reservations.
			await sch.submitArtifact("p-res", "T1", [{ path: "t1.txt", sha256: sha256Hex("t1") }], {
				budgetReserved: 99_999,
				budgetActual: 5_000,
				autoCreateBlindReview: true,
				reviewerBotId: "rev",
			});
			expect(db.getPlan("p-res")).toMatchObject({ rootBudgetUsed: 5_000, rootBudgetReserved: 40_000 });

			// Passing budgetReserved=0 on T2 must STILL release T2's 30_000 reservation.
			await sch.submitArtifact("p-res", "T2", [{ path: "t2.txt", sha256: sha256Hex("t2") }], {
				budgetReserved: 0,
				budgetActual: 8_000,
			});
			expect(db.getPlan("p-res")).toMatchObject({ rootBudgetUsed: 13_000, rootBudgetReserved: 10_000 });

			// confirmFreezePlan releases T3's 10_000 reservation.
			sch.submitParamCard("p-res", "T3", {
				cardId: "c1",
				studyId: "st1",
				domain: "general",
				parameters: [
					{
						name: "alpha",
						paperValue: 0.05,
						selectedValue: 0.05,
						diffReasonCode: "match",
						excerpt: { sourcePath: "paper.pdf" },
					},
				],
			});
			await sch.confirmFreezePlan("p-res", "T3", "dr-reviewer");
			expect(db.getPlan("p-res")?.rootBudgetReserved).toBe(0);

			// blind_review claim + approve releases reservation; downstream invalidation releases reservation.
			sch.claimTicket("p-res", "T1:blind_review", "rev", "ar1", 7_000);
			sch.claimTicket("p-res", "T4", "w4", "a4", 12_000);
			expect(db.getPlan("p-res")?.rootBudgetReserved).toBe(19_000);
			await sch.submitReview("p-res", "T1:blind_review", "rev", "approve", "Looks good");
			expect(db.getPlan("p-res")?.rootBudgetReserved).toBe(12_000);
			const updated = await sch.submitArtifact("p-res", "T1", [
				{ path: "t1.txt", sha256: sha256Hex("t1-v2") },
			]);
			expect(updated.invalidation?.invalidatedTicketIds).toEqual(
				expect.arrayContaining(["T1:blind_review", "T4"]),
			);
			expect(db.getTicket("p-res", "T4")).toMatchObject({ status: "ready" });
			expect(db.getTicket("p-res", "T4")?.budgetReserved).toBeUndefined();
			expect(db.getPlan("p-res")?.rootBudgetReserved).toBe(0);
		});
	},
);

it("Fix 3 (tool boundary): rejects negative budgetActual/budgetReserved on submit_artifact", async () => {
	await withDb("sqlite", "tool-neg", async (db) => {
		const coord = createFakeHost({ cwd: env.root, sessionId: "main-neg" });
		const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
		await tool.execute(
			"c",
			{
				action: "create",
				planId: "p-neg",
				title: "Neg",
				rootBudgetLimit: 50_000,
				tickets: [{ ticketId: "T1", kind: "task", title: "T1" }],
			},
			undefined,
			undefined,
			coord.ctx,
		);
		await expect(
			tool.execute(
				"sa",
				{
					action: "submit_artifact",
					planId: "p-neg",
					ticketId: "T1",
					artifacts: [{ path: "a.txt", sha256: sha256Hex("a") }],
					budgetActual: -10,
				},
				undefined,
				undefined,
				coord.ctx,
			),
		).rejects.toThrow(/budgetActual must be a finite non-negative number/);
	});
});

it("Fix 4: blocks tainted chain provenance and reserved static bot IDs when binding planId/ticketId", async () => {
	writeStaticBot("analyst");
	writeStaticBot("coordinator");
	const host = createFakeHost({ cwd: env.root, sessionId: "main-static-sec" });
	piBots(host.pi);
	const subagent = must(host.tools.get("subagent"), "subagent");
	const brief = { goal: "G", scope: "S", acceptance: "A", verify: "V", report: "R" };

	await expect(
		subagent.execute(
			"res-id",
			{ bot: "coordinator", planId: "p1", ticketId: "T1", task: "Do work", brief, waitMode: "sync" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/Invalid swarm memberId/i);

	// Tainted session cannot bind static bot to planId.
	getRuntimeState().runContexts.set(
		"sess-tainted-static",
		makeChildRunCtx("sess-tainted-static", "t-caller", { tainted: true }),
	);
	const taintedHost = createFakeHost({ cwd: env.root, sessionId: "sess-tainted-static" });
	await expect(
		subagent.execute(
			"t-bind",
			{ bot: "analyst", planId: "p1", ticketId: "T1", task: "Do work", brief, waitMode: "sync" },
			undefined,
			undefined,
			taintedHost.ctx,
		),
	).rejects.toThrow(/Blocked/i);
});
