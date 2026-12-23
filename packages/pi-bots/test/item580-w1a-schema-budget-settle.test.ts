import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getOrCreateRootCounters, getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { syncPlanBudgetUsed } from "../src/swarm/budget-sync.js";
import { settleEphemeralTicketDoneTx } from "../src/swarm/member-ticket-settle.js";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import {
	ARTIFACT_DIGEST_JSON_SCHEMA,
	PARAMETER_CARD_JSON_SCHEMA,
	RESEARCH_PLAN_PARAMETERS,
	RESEARCH_TICKET_INPUT_JSON_SCHEMA,
} from "../src/swarm/research-plan-schema.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext } from "../src/types.js";
import { createFakeHost, type FakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const BACKENDS: readonly PlanDbBackendKind[] = ["sqlite", "jsonl"];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i580-w1a-"));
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
		`---\nid: ${botId}\nname: ${botId}\ndescription: Static worker ${botId}\ntools: read, write, bash\npermission: full\ncapabilities:\n  exec: true\n  egress: true\n---\nYou are ${botId}.\n`,
		"utf8",
	);
}

function registerTaintedChild(sessionId: string, botId: string): FakeHost {
	const host = createFakeHost({ cwd: env.root, sessionId });
	const built = buildEphemeralBotDefinition({
		ephemeralRole: { id: botId, name: botId, brief: "work", capabilities: { exec: true, egress: false } },
		ctx: createFakeHost({ cwd: env.root, sessionId: "main-parent" }).ctx,
	});
	const runCtx: RunContext = {
		runId: `run-${botId}`,
		dispatchId: `disp-${botId}`,
		rootRunId: "root-child",
		sessionId,
		parentSessionId: "main-parent",
		botId,
		bot: built.bot,
		callChain: ["main", botId],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: false,
		cwd: env.root,
		budget: DEFAULT_RUN_BUDGET,
		tainted: true,
		taintSources: ["web_fetch"],
	};
	getRuntimeState().runContexts.set(sessionId, runCtx);
	return host;
}

it("Req 1: exposes complete JSON Schema for tickets[], card, and artifacts on RESEARCH_PLAN_PARAMETERS", () => {
	expect(RESEARCH_PLAN_PARAMETERS.properties.tickets.items).toBe(RESEARCH_TICKET_INPUT_JSON_SCHEMA);
	expect(RESEARCH_TICKET_INPUT_JSON_SCHEMA.required).toEqual(["ticketId", "kind", "title"]);
	expect(RESEARCH_TICKET_INPUT_JSON_SCHEMA.properties.kind.enum).toEqual([
		"task",
		"blind_review",
		"question",
		"param_card",
		"blocker",
	]);
	expect(RESEARCH_TICKET_INPUT_JSON_SCHEMA.properties.allowTainted).toBeDefined();
	expect(RESEARCH_PLAN_PARAMETERS.properties.card).toBe(PARAMETER_CARD_JSON_SCHEMA);
	expect(PARAMETER_CARD_JSON_SCHEMA.required).toEqual(["cardId", "studyId", "domain", "parameters"]);
	expect(RESEARCH_PLAN_PARAMETERS.properties.artifacts.items).toBe(ARTIFACT_DIGEST_JSON_SCHEMA);
	expect(ARTIFACT_DIGEST_JSON_SCHEMA.required).toEqual(["path", "sha256"]);
});

it.each(BACKENDS)(
	"(%s) Req 2: separates rootBudgetReserved from rootBudgetUsed, releases on auto-settle, and formats Budget exceeded details",
	async (backend) => {
		await withDb(backend, "budget-split", (db) => {
			const sch = new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS });
			sch.createPlan({
				planId: "p-bud",
				swarmId: "s-bud",
				title: "Budget split",
				rootBudgetLimit: 100_000,
				tickets: [
					{ ticketId: "T1", kind: "task", title: "Step 1" },
					{ ticketId: "T2", kind: "task", title: "Step 2" },
				],
			});
			sch.claimTicket("p-bud", "T1", "w1", "a1", 40_000);
			expect(db.getPlan("p-bud")?.rootBudgetUsed).toBe(0);
			expect(db.getPlan("p-bud")?.rootBudgetReserved).toBe(40_000);

			// Exceeding remaining (60_000) reports exact used / reserved / limit / remaining diagnostics.
			expect(() => sch.claimTicket("p-bud", "T2", "w2", "a2", 70_000)).toThrow(
				/Budget exceeded.*requested=70000.*used=0.*reserved=40000.*limit=100000.*remaining=60000/,
			);

			// Auto-settle releases T1's 40_000 reservation without double-counting into rootBudgetUsed.
			db.transaction((tx) =>
				settleEphemeralTicketDoneTx(tx, {
					planId: "p-bud",
					memberId: "w1",
					ticketId: "T1",
					summary: "Done T1",
					now: NOW_ISO,
				}),
			);
			expect(db.getPlan("p-bud")?.rootBudgetReserved).toBe(0);
			expect(db.getPlan("p-bud")?.rootBudgetUsed).toBe(0);
			expect(db.getTicket("p-bud", "T1")?.status).toBe("done");
		});
	},
);

it("Req 2: budget-sync never charges unrelated subagents by cwd fallback when planId is absent", () => {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId: "p-cwd",
			swarmId: "s-cwd",
			title: "CWD isolation",
			projectDir: env.root,
			rootBudgetLimit: 100_000,
			tickets: [{ ticketId: "T1", kind: "task", title: "Step 1" }],
		});
	} finally {
		db.close();
	}
	const counters = getOrCreateRootCounters("root-unrelated");
	syncPlanBudgetUsed({
		agentDir: env.agentDir,
		cwd: env.root,
		rootRunId: "root-unrelated",
		usedTokens: 55_000,
		counters,
	});
	const dbCheck = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(dbCheck.getPlan("p-cwd")?.rootBudgetUsed).toBe(0);
		expect(counters.planId).toBeUndefined();
	} finally {
		dbCheck.close();
	}
});

it("Req 3A: static bot dispatched with planId + ticketId auto-settles ticket on completion", async () => {
	writeStaticBot("analyst");
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId: "p-static",
			swarmId: "s-static",
			title: "Static bot settle",
			projectDir: env.root,
			rootBudgetLimit: 200_000,
			tickets: [{ ticketId: "T1", kind: "task", title: "Run analysis" }],
		});
	} finally {
		db.close();
	}
	const host = createFakeHost({ cwd: env.root, sessionId: "main-static" });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: () => reportSuccess(host.pi, req.runContext.sessionId, "Static analysis complete"),
				getLastAssistantText: () => "Static analysis complete",
			},
		});
	});
	const subagent = must(host.tools.get("subagent"), "subagent");
	const res = await subagent.execute(
		"s-static-1",
		{
			bot: "analyst",
			planId: "p-static",
			ticketId: "T1",
			task: "Analyze cohort",
			brief: {
				goal: "Analyze",
				scope: "cohort",
				acceptance: "report",
				verify: "check",
				report: "summary",
			},
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect((res.details as { status: string }).status).toBe("completed");
	const dbAfter = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(dbAfter.getTicket("p-static", "T1")?.status).toBe("done");
		expect(dbAfter.getPlan("p-static")?.status).toBe("completed");
		expect(dbAfter.getMember("p-static", "analyst")).toMatchObject({
			ephemeral: false,
			presetBotId: "analyst",
			status: "done",
		});
	} finally {
		dbAfter.close();
	}
});

it.each(BACKENDS)(
	"(%s) Req 3B: tainted child update_member transitions to recoverable needs_review or settles when allowTainted=true",
	async (backend) => {
		await withDb(backend, "tainted-recover", async (db) => {
			const coord = createFakeHost({ cwd: env.root, sessionId: "main-parent" });
			const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
			const run = (h: FakeHost, id: string, p: Record<string, unknown>) =>
				tool.execute(id, { planId: "p-tr", ...p }, undefined, undefined, h.ctx);
			await run(coord, "c", {
				action: "create",
				title: "Tainted recovery",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T-strict", kind: "task", title: "Strict untainted" },
					{ ticketId: "T-allow", kind: "task", title: "Explicit allowTainted", allowTainted: true },
				],
			});
			await run(coord, "s1", {
				action: "spawn_member",
				memberId: "scout-strict",
				brief: "T-strict",
				currentTicketId: "T-strict",
			});
			await run(coord, "s2", {
				action: "spawn_member",
				memberId: "scout-allow",
				brief: "T-allow",
				currentTicketId: "T-allow",
			});
			const c1 = registerTaintedChild("sess-strict", "scout-strict");
			const c2 = registerTaintedChild("sess-allow", "scout-allow");

			// Strict ticket: transitions member to recoverable needs_review, ticket stays ready.
			const u1 = await run(c1, "u1", { action: "update_member", status: "done" });
			expect(db.getMember("p-tr", "scout-strict")?.status).toBe("needs_review");
			expect(db.getTicket("p-tr", "T-strict")?.status).toBe("ready");
			expect(u1.details).toMatchObject({ needsReview: true });
			const st = await run(coord, "st", { action: "status" });
			expect(st.details).toMatchObject({ needsReviewMemberIds: ["scout-strict"] });

			// allowTainted ticket: settles directly while preserving monotonic taint.
			await run(c2, "u2", { action: "update_member", status: "done" });
			expect(db.getMember("p-tr", "scout-allow")?.status).toBe("done");
			expect(db.getTicket("p-tr", "T-allow")).toMatchObject({ status: "done", tainted: true });
			expect(db.getTicket("p-tr", "T-allow")?.taintSources).toContain("web_fetch");

			// Coordinator recovers T-strict from needs_review -> done with monotonic taint.
			await run(coord, "u1-coord", {
				action: "update_member",
				memberId: "scout-strict",
				status: "done",
			});
			expect(db.getTicket("p-tr", "T-strict")).toMatchObject({ status: "done", tainted: true });
			expect(db.getPlan("p-tr")?.status).toBe("completed");
		});
	},
);
