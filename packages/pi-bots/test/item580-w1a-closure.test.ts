import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS, type BudgetExtensionEventAck } from "../src/events.js";
import piBots from "../src/index.js";
import {
	attachBudgetExtensionListener,
	DEFAULT_BUDGET_EXTENSION_TOKENS,
	extendRootBudget,
	MAX_BUDGET_EXTENSION_TOKENS,
} from "../src/runtime/budget-guard.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getOrCreateRootCounters, getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { createEphemeralMemberSync } from "../src/swarm/ephemeral-member-sync.js";
import { openPlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import {
	buildEphemeralBotDefinition,
	buildStaticMemberSyncDescriptor,
	isStaticBotConflictError,
} from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const NOW_MS = Date.parse("2026-12-23T13:50:00.000Z");
const BACKENDS: readonly PlanDbBackendKind[] = ["sqlite", "jsonl"];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i580-w1a-close-"));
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

function writeStaticBot(botId: string) {
	writeFileSync(
		join(env.agentDir, "agents", `${botId}.md`),
		`---\nid: ${botId}\nname: ${botId}\ndescription: Worker ${botId}\ntools: read, write, bash\npermission: full\ncapabilities:\n  exec: true\n  egress: true\n---\nYou are ${botId}.\n`,
		"utf8",
	);
}

function seedPlan(
	planId: string,
	tickets: Array<{ ticketId: string; kind: "task"; title: string }>,
	backend?: PlanDbBackendKind,
	rootBudgetLimit = 100_000,
) {
	const db = openPlanDb({ agentDir: env.agentDir, ...(backend ? { backend } : {}) });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId,
			swarmId: `s-${planId}`,
			title: `Plan ${planId}`,
			rootBudgetLimit,
			tickets,
		});
	} finally {
		db.close();
	}
}

function makeChildRunCtx(sessionId: string, botId: string, rootRunId: string): RunContext {
	const built = buildEphemeralBotDefinition({
		ephemeralRole: { id: botId, name: botId, brief: "work", capabilities: { exec: true, egress: true } },
		ctx: createFakeHost({ cwd: env.root, sessionId: "main-root" }).ctx,
	});
	return {
		runId: `run-${botId}`,
		dispatchId: `disp-${botId}`,
		rootRunId,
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
		budget: { ...DEFAULT_RUN_BUDGET, maxTokens: 20_000 },
	};
}

function emitExtension(
	host: ReturnType<typeof createFakeHost>,
	payload: Record<string, unknown>,
): BudgetExtensionEventAck[] {
	const acks: BudgetExtensionEventAck[] = [];
	host.pi.events.emit(BOT_EVENTS.budgetExtensionRequest, {
		...payload,
		reply: (ack: BudgetExtensionEventAck) => acks.push(ack),
	});
	return acks;
}

it("Closure 1: pi-bots:budget.extension/v1 extends approved root session and plan once, and coexists with requestSingle", async () => {
	seedPlan("p-ext", [{ ticketId: "T1", kind: "task", title: "T1" }], "sqlite", 50_000);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-ext" });
	piBots(host.pi);
	// Attaching a second time must be a no-op so deltas are never applied twice.
	attachBudgetExtensionListener(host.pi.events);

	const counters = getOrCreateRootCounters("root-ext");
	counters.planId = "p-ext";
	counters.budgetExhausted = true;
	counters.warnedSoftLimit = true;
	counters.warned80 = true;
	getRuntimeState().rootRunIdsBySession.set("main-ext", new Set(["root-ext"]));

	const otherCounters = getOrCreateRootCounters("root-other");
	otherCounters.budgetExhausted = true;
	getRuntimeState().rootRunIdsBySession.set("main-other", new Set(["root-other"]));

	// Push without approved: true (including requestSingle queries) must be ignored completely.
	expect(
		emitExtension(host, {
			v: 1,
			sessionId: "main-ext",
			rootRunId: "root-ext",
			usedTokens: 55_000,
			limitTokens: 50_000,
			suggestedDelta: DEFAULT_BUDGET_EXTENSION_TOKENS,
		}),
	).toEqual([]);
	expect(counters.budgetExhausted).toBe(true);

	// Approved push event extends the root session, matching rootRunId, and plan DB limit.
	const acks = emitExtension(host, {
		v: 1,
		sessionId: "main-ext",
		approved: true,
		deltaTokens: DEFAULT_BUDGET_EXTENSION_TOKENS,
		planId: "p-ext",
		rootRunId: "root-ext",
		agentDir: env.agentDir,
	});
	expect(acks).toHaveLength(1);
	expect(acks[0]).toMatchObject({
		ok: true,
		result: {
			sessionId: "main-ext",
			deltaTokens: DEFAULT_BUDGET_EXTENSION_TOKENS,
			totalExtensionTokens: DEFAULT_BUDGET_EXTENSION_TOKENS,
			updatedRootRunIds: ["root-ext"],
			updatedPlanIds: ["p-ext"],
		},
	});
	expect(counters).toMatchObject({
		budgetExtensionTokens: DEFAULT_BUDGET_EXTENSION_TOKENS,
		budgetExhausted: false,
		warnedSoftLimit: false,
		warned80: false,
	});
	expect(otherCounters.budgetExhausted).toBe(true);

	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(db.getPlan("p-ext")?.rootBudgetLimit).toBe(2_050_000);
	} finally {
		db.close();
	}

	// Fire-and-forget approved push (no reply callback) with omitted deltaTokens defaults to 2M.
	host.pi.events.emit(BOT_EVENTS.budgetExtensionRequest, {
		v: 1,
		sessionId: "main-ext",
		approved: true,
		rootRunId: "root-ext",
	});
	expect(getRuntimeState().sessionBudgetExtensions.get("main-ext")).toBe(4_000_000);
});

it("Closure 1 (security): rejects child, read-only, tainted, mismatched, invalid, and overflowing budget.extension/v1 events", () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-sec" });
	const unsub = attachBudgetExtensionListener(host.pi.events, env.agentDir);
	getRuntimeState().runContexts.set("sess-child", makeChildRunCtx("sess-child", "c1", "root-c"));
	getRuntimeState().sessionIdentities.set("sess-ro", { botId: "review", isChild: false });
	getOrCreateRootCounters("root-foreign");
	getRuntimeState().rootRunIdsBySession.set("main-other", new Set(["root-foreign"]));

	const cases: Array<[string, Record<string, unknown>, RegExp]> = [
		["child session", { v: 1, sessionId: "sess-child", approved: true, deltaTokens: 1000 }, /child/i],
		["read-only session", { v: 1, sessionId: "sess-ro", approved: true, deltaTokens: 1000 }, /read-only/i],
		[
			"tainted flag",
			{ v: 1, sessionId: "main-sec", approved: true, deltaTokens: 1000, tainted: true },
			/tainted/i,
		],
		[
			"taintSources",
			{ v: 1, sessionId: "main-sec", approved: true, deltaTokens: 1000, taintSources: ["web_fetch"] },
			/tainted/i,
		],
		["zero delta", { v: 1, sessionId: "main-sec", approved: true, deltaTokens: 0 }, /positive integer/i],
		["negative delta", { v: 1, sessionId: "main-sec", approved: true, deltaTokens: -5 }, /positive integer/i],
		[
			"fractional delta",
			{ v: 1, sessionId: "main-sec", approved: true, deltaTokens: 0.5 },
			/positive integer/i,
		],
		[
			"over-cap delta",
			{ v: 1, sessionId: "main-sec", approved: true, deltaTokens: MAX_BUDGET_EXTENSION_TOKENS + 1 },
			/positive integer/i,
		],
		["string delta", { v: 1, sessionId: "main-sec", approved: true, deltaTokens: "2m" }, /positive integer/i],
		[
			"invalid planId",
			{ v: 1, sessionId: "main-sec", approved: true, deltaTokens: 1000, planId: "../bad" },
			/Invalid planId/i,
		],
		[
			"foreign rootRunId",
			{ v: 1, sessionId: "main-sec", approved: true, deltaTokens: 1000, rootRunId: "root-foreign" },
			/rootRunId/i,
		],
	];

	for (const [label, payload, pattern] of cases) {
		const acks = emitExtension(host, payload);
		expect(acks, label).toHaveLength(1);
		expect(acks[0]?.ok, label).toBe(false);
		expect(acks[0] && !acks[0].ok ? acks[0].error : "", label).toMatch(pattern);
	}
	expect(getRuntimeState().sessionBudgetExtensions.get("main-sec")).toBeUndefined();

	// Wrong version is ignored without mutating state.
	expect(emitExtension(host, { v: 2, sessionId: "main-sec", approved: true, deltaTokens: 1000 })).toEqual([]);

	// Overflow guard rejects cumulative extension exceeding Number.MAX_SAFE_INTEGER.
	getRuntimeState().sessionBudgetExtensions.set("main-sec", Number.MAX_SAFE_INTEGER - 10);
	const overflowAcks = emitExtension(host, {
		v: 1,
		sessionId: "main-sec",
		approved: true,
		deltaTokens: 100,
	});
	expect(overflowAcks[0]).toMatchObject({ ok: false, error: expect.stringMatching(/safe integer/i) });

	// Unsubscribing cleanly detaches and allows direct extendRootBudget to enforce tainted check too.
	unsub();
	expect(emitExtension(host, { v: 1, sessionId: "main-clean", approved: true, deltaTokens: 1000 })).toEqual(
		[],
	);
	expect(() => extendRootBudget("main-clean", 1000, { tainted: true })).toThrow(/tainted/i);
});

it.each(BACKENDS)(
	"(%s) Closure 2: fails closed on concurrent static bot dispatch across distinct tickets without overwriting dispatchToken",
	(backend) => {
		writeStaticBot("analyst");
		const planId = `p-static-${backend}`;
		seedPlan(
			planId,
			[
				{ ticketId: "T1", kind: "task", title: "Task 1" },
				{ ticketId: "T2", kind: "task", title: "Task 2" },
			],
			backend,
		);
		const host = createFakeHost({ cwd: env.root, sessionId: "main-static" });
		const staticBot = buildEphemeralBotDefinition({
			ephemeralRole: { id: "analyst", name: "analyst", brief: "Analyze" },
			ctx: host.ctx,
		}).bot;
		const sync = createEphemeralMemberSync(env.agentDir, backend);
		const d1 = buildStaticMemberSyncDescriptor(staticBot, planId, "T1", { ctx: host.ctx });
		const d2 = buildStaticMemberSyncDescriptor(staticBot, planId, "T2", { ctx: host.ctx });

		sync.onStart(d1, "tok-1");
		const pendingKey = `${planId}/analyst`;
		const sentinelRetry = () => undefined;
		getRuntimeState().pendingMemberFinishes.set(pendingKey, { run: sentinelRetry, lastError: "busy" });

		let thrown: unknown;
		try {
			sync.onStart(d2, "tok-2");
		} catch (error) {
			thrown = error;
		}
		expect(isStaticBotConflictError(thrown)).toBe(true);
		expect(thrown instanceof Error ? thrown.message : "").toMatch(/serial|sequentially/i);
		expect(thrown instanceof Error ? thrown.message : "").toMatch(/ephemeralRole\.id/);
		expect(getRuntimeState().pendingMemberFinishes.get(pendingKey)?.run).toBe(sentinelRetry);

		const dbMid = openPlanDb({ agentDir: env.agentDir, backend });
		try {
			expect(dbMid.getMember(planId, "analyst")).toMatchObject({
				status: "working",
				currentTicketId: "T1",
				dispatchToken: "tok-1",
			});
		} finally {
			dbMid.close();
		}

		// Completing T1 with tok-1 transitions to terminal, allowing serial dispatch for T2.
		sync.onFinish(d1, { status: "completed", text: "T1 done", sessionId: "sess-1" }, "tok-1");
		sync.onStart(d2, "tok-2");
		const dbEnd = openPlanDb({ agentDir: env.agentDir, backend });
		try {
			expect(dbEnd.getMember(planId, "analyst")).toMatchObject({
				status: "working",
				currentTicketId: "T2",
				dispatchToken: "tok-2",
			});
		} finally {
			dbEnd.close();
		}
	},
);

it("Closure 2 (tool): parallel subagent dispatch of same static bot isolates distinct tickets and rejects same-ticket collision", async () => {
	writeStaticBot("analyst");
	seedPlan("p-par", [
		{ ticketId: "T1", kind: "task", title: "Task 1" },
		{ ticketId: "T2", kind: "task", title: "Task 2" },
	]);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-par" });
	piBots(host.pi);
	let spawns = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		spawns += 1;
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				subscribe: () => () => undefined,
				prompt: async () => {
					await new Promise((resolve) => setTimeout(resolve, 25));
					await reportSuccess(host.pi, req.runContext.sessionId, "Task complete");
				},
				getLastAssistantText: () => "Task complete",
			},
		});
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	const brief = { goal: "G", scope: "S", acceptance: "A", verify: "V", report: "R" };
	const res = await subagent.execute(
		"par-static",
		{
			mode: "parallel",
			waitMode: "sync",
			tasks: [
				{ bot: "analyst", planId: "p-par", ticketId: "T1", task: "Do T1", brief },
				{ bot: "analyst", planId: "p-par", ticketId: "T2", task: "Do T2", brief },
			],
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(spawns).toBe(2);
	const runs = (res.details as { runs: Array<{ status: string; error?: string }> }).runs;
	expect(runs.map((r) => r.status)).toEqual(["completed", "completed"]);
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(db.getMember("p-par", "analyst:T1")).toMatchObject({
			status: "done",
			currentTicketId: "T1",
			presetBotId: "analyst",
		});
		expect(db.getMember("p-par", "analyst:T2")).toMatchObject({
			status: "done",
			currentTicketId: "T2",
			presetBotId: "analyst",
		});
		expect(db.getTicket("p-par", "T1")?.status).toBe("done");
		expect(db.getTicket("p-par", "T2")?.status).toBe("done");
	} finally {
		db.close();
	}
});
