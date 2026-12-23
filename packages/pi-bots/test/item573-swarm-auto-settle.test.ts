import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveEffectiveRunBudget } from "../src/runtime/budget-guard.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { upsertRunRecord } from "../src/store/runs.js";
import { createEphemeralMemberSync } from "../src/swarm/ephemeral-member-sync.js";
import { reconcileStaleWorkingMembers } from "../src/swarm/member-reconcile.js";
import { settleEphemeralTicketDoneTx } from "../src/swarm/member-ticket-settle.js";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import {
	RESEARCH_PLAN_PARAMETERS,
	type ResearchSwarmMemberSnapshot,
} from "../src/swarm/swarm-board-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext } from "../src/types.js";
import { createFakeHost, type FakeHost, must } from "./fake-host.js";

const NOW_ISO = "2026-12-23T06:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const IH = "ih-q3q4-design-2026";
const BACKENDS: readonly PlanDbBackendKind[] = ["sqlite", "jsonl"];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i573-settle-"));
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

const exec = (tool: ToolDefinition, host: FakeHost, id: string, params: Record<string, unknown>) =>
	tool.execute(id, params, undefined, undefined, host.ctx);

function seedIhPlan(db: PlanDb): void {
	new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
		planId: IH,
		swarmId: `swarm-${IH}`,
		title: "IH Q3-Q4 design",
		projectDir: env.root,
		rootBudgetLimit: 120_000,
		tickets: [
			{ ticketId: "T1-geo-data-scout", kind: "task", title: "GEO data scout" },
			{ ticketId: "T2-lit-gap-strategist", kind: "task", title: "Lit gap" },
			{
				ticketId: "T3-proposal-architect",
				kind: "task",
				title: "Proposal",
				deps: ["T1-geo-data-scout", "T2-lit-gap-strategist"],
			},
		],
	});
}

function mkMember(
	memberId: string,
	status: ResearchSwarmMemberSnapshot["status"],
	extra: Partial<ResearchSwarmMemberSnapshot> = {},
): ResearchSwarmMemberSnapshot {
	const terminal = status === "done" || status === "failed" || status === "stopped";
	return {
		memberId,
		displayName: memberId,
		roleSummary: `Role ${memberId}`,
		brief: `Brief ${memberId}`,
		ephemeral: true,
		status,
		capabilities: { exec: true, egress: false },
		spawnedAt: NOW_ISO,
		updatedAt: NOW_ISO,
		...(terminal ? { stoppedAt: NOW_ISO } : {}),
		...extra,
	};
}

function registerChild(
	sessionId: string,
	botId: string,
	opts: { exec: boolean; tainted?: boolean },
): FakeHost {
	const host = createFakeHost({ cwd: env.root, sessionId });
	const built = buildEphemeralBotDefinition({
		ephemeralRole: { id: botId, name: botId, brief: "w", capabilities: { exec: opts.exec, egress: false } },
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
		...(opts.tainted ? { tainted: true, taintSources: ["web_fetch"] } : {}),
	};
	getRuntimeState().runContexts.set(sessionId, runCtx);
	return host;
}

function recordDoneRun(memberId: string, sessionId: string, summary: string): void {
	upsertRunRecord(
		{
			v: 1,
			runId: `run-${memberId}`,
			rootRunId: "root-rec",
			sessionId,
			planId: IH,
			from: "main",
			to: memberId,
			depth: 1,
			round: 1,
			status: "completed",
			state: "finished",
			outcome: "succeeded",
			summary,
			revision: 2,
			cwd: env.root,
			task: "run",
			tokenUsage: 200,
			startedAt: NOW_ISO,
			finishedAt: NOW_ISO,
		},
		env.agentDir,
	);
}

it.each(BACKENDS)(
	"(%s) settles T1/T2, unlocks T3, and completes plan via settleEphemeralTicketDoneTx",
	async (backend) => {
		await withDb(backend, "tx", (db) => {
			seedIhPlan(db);
			const settle = (memberId: string, ticketId: string, summary: string) =>
				db.transaction((tx) =>
					settleEphemeralTicketDoneTx(tx, { planId: IH, memberId, ticketId, summary, now: NOW_ISO }),
				);
			expect(settle("ih-data-scout", "T1-geo-data-scout", "GSE127487 verified")).toEqual({
				settledTicketIds: ["T1-geo-data-scout"],
				advancedTicketIds: [],
				planCompleted: false,
			});
			expect(db.getTicket(IH, "T3-proposal-architect")?.status).toBe("pending");
			expect(settle("ih-lit-strategist", "T2-lit-gap-strategist", "Lit gaps").advancedTicketIds).toEqual([
				"T3-proposal-architect",
			]);
			expect(db.getTicket(IH, "T3-proposal-architect")?.status).toBe("ready");
			expect(settle("ih-protocol-architect", "T3-proposal-architect", "Delivered").planCompleted).toBe(true);
			expect(db.getPlan(IH)?.status).toBe("completed");
			expect(db.getTicket(IH, "T1-geo-data-scout")?.summary).toContain("GSE127487");
		});
	},
);

it.each(BACKENDS)("(%s) converges stuck ih-q3q4 legacy snapshot on status", async (backend) => {
	await withDb(backend, "legacy", async (db) => {
		const host = createFakeHost({ cwd: env.root, sessionId: "main-legacy" });
		const tool = makeResearchPlanTool(host.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
		seedIhPlan(db);
		db.putMember(IH, mkMember("ih-data-scout", "done", { currentTicketId: "T1-geo-data-scout" }));
		db.putMember(IH, mkMember("ih-lit-strategist", "done", { currentTicketId: "T2-lit-gap-strategist" }));
		db.putMember(IH, mkMember("ih-protocol-architect", "done", { currentTicketId: "T3-proposal-architect" }));
		db.putMember(IH, mkMember("blind-reviewer", "done"));
		db.appendBoardPost(IH, {
			planId: IH,
			authorId: "ih-data-scout",
			targetIds: ["coordinator"],
			kind: "handoff",
			ticketId: "T1-geo-data-scout",
			text: "GEO datasets verified",
			createdAt: NOW_ISO,
		});
		const status = await exec(tool, host, "st", { action: "status", planId: IH });
		expect(JSON.stringify(status.content)).toContain("[completed]: done=3/3, ready=0, blocked=0.");
		expect(db.getPlan(IH)?.status).toBe("completed");
		expect(db.getTicket(IH, "T1-geo-data-scout")?.summary).toContain("GEO datasets verified");
		expect(db.getTicket(IH, "T3-proposal-architect")?.status).toBe("done");
	});
});

it.each(BACKENDS)("(%s) reconciles out-of-order stale working members", async (backend) => {
	await withDb(backend, "reconcile", (db) => {
		seedIhPlan(db);
		const entries = [
			["ih-protocol-architect", "T3-proposal-architect", "sess-3", "Proposal complete"],
			["ih-data-scout", "T1-geo-data-scout", "sess-1", "GEO complete"],
			["ih-lit-strategist", "T2-lit-gap-strategist", "sess-2", "Lit complete"],
		] as const;
		for (const [memberId, ticketId, sessionId, summary] of entries) {
			db.putMember(
				IH,
				mkMember(memberId, "working", { currentTicketId: ticketId, childSessionId: sessionId }),
			);
			recordDoneRun(memberId, sessionId, summary);
		}
		expect(reconcileStaleWorkingMembers(db, IH, env.agentDir)).toHaveLength(3);
		expect(db.getPlan(IH)?.status).toBe("completed");
		expect(db.getTicket(IH, "T3-proposal-architect")?.status).toBe("done");
	});
});

it.each(BACKENDS)(
	"(%s) update_member settles, promotes pending deps, and warns on unbound",
	async (backend) => {
		await withDb(backend, "upd", async (db) => {
			const host = createFakeHost({ cwd: env.root, sessionId: "main-upd" });
			const tool = makeResearchPlanTool(host.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
			const run = (id: string, p: Record<string, unknown>) => exec(tool, host, id, { planId: "p-rem", ...p });
			await run("c", {
				action: "create",
				title: "Remaining",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T1", kind: "task", title: "S1" },
					{ ticketId: "T2", kind: "task", title: "S2", deps: ["T1"] },
					{ ticketId: "T3", kind: "task", title: "Unbound", deps: ["T2"] },
				],
			});
			db.putMember("p-rem", mkMember("worker-1", "done", { currentTicketId: "T1" }));
			await run("s2", { action: "spawn_member", memberId: "worker-2", brief: "T2", currentTicketId: "T2" });
			const upd = await run("u2", {
				action: "update_member",
				memberId: "worker-2",
				status: "done",
				summary: "Done T2",
			});
			expect((upd.details as { settledTicketIds?: string[] }).settledTicketIds).toEqual(["T1", "T2"]);
			const statuses = ["T1", "T2", "T3"].map((id) => db.getTicket("p-rem", id)?.status);
			expect(statuses).toEqual(["done", "done", "ready"]);
			const st = await run("st", { action: "status" });
			expect(db.getPlan("p-rem")?.status).toBe("active");
			expect(JSON.stringify(st.content)).toContain("unbound ready/pending ticket(s) remain (T3)");
			expect(st.details).toMatchObject({ unboundRemainingTicketIds: ["T3"] });
		});
	},
);

it("syncEphemeralFinish preserves param_card, blind_review, blocker, isolated, and ownership gates", () => {
	const db = openPlanDb({ agentDir: env.agentDir });
	const host = createFakeHost({ cwd: env.root, sessionId: "main-gates" });
	try {
		const scheduler = new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS });
		scheduler.createPlan({
			planId: "p-gates",
			swarmId: "s-gates",
			title: "Gates",
			rootBudgetLimit: 120_000,
			tickets: [
				{ ticketId: "T1", kind: "task", title: "Public" },
				{ ticketId: "T-other", kind: "task", title: "Other" },
				{ ticketId: "T-blk", kind: "task", title: "Blocked" },
				{ ticketId: "T-iso", kind: "task", title: "Isolated", blindVisibility: "isolated" },
				{ ticketId: "P1", kind: "param_card", title: "Param" },
				{ ticketId: "T-ap", kind: "task", title: "After param", deps: ["P1"] },
				{ ticketId: "B1", kind: "blind_review", title: "Blind", deps: ["T1"] },
				{ ticketId: "T-ab", kind: "task", title: "After blind", deps: ["B1"] },
			],
		});
		scheduler.claimTicket("p-gates", "T-other", "owner-b", "att-other");
		db.upsertTicket({
			...must(db.getTicket("p-gates", "T-blk")),
			ticketId: "T-blk:blk",
			kind: "blocker",
			status: "blocked",
			parentTicketId: "T-blk",
		});
		const sync = createEphemeralMemberSync(env.agentDir);
		const pairs = "T1,T-other,T-blk,T-iso,P1,T-ap,B1,T-ab".split(",");
		for (const [i, ticketId] of pairs.entries()) {
			const id = `w-${i}`;
			const built = buildEphemeralBotDefinition({
				ephemeralRole: { id, name: id, brief: "w", planId: "p-gates", ticketId },
				ctx: host.ctx,
			});
			sync.onStart(built);
			sync.onFinish(built, { status: "completed", text: `done-${id}`, sessionId: `sess-${id}` });
		}
		const actual = pairs.map((id) => db.getTicket("p-gates", id)?.status);
		expect(actual).toEqual(["done", "claimed", "ready", "ready", "ready", "pending", "ready", "pending"]);
		expect(db.getPlan("p-gates")?.status).toBe("active");
	} finally {
		db.close();
	}
});

it("blocks read-only or tainted child update_member from auto-settling untainted tasks", async () => {
	await withDb("sqlite", "auth", async (db) => {
		const coord = createFakeHost({ cwd: env.root, sessionId: "main-parent" });
		const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
		const run = (h: FakeHost, id: string, p: Record<string, unknown>) =>
			exec(tool, h, id, { planId: "p-auth", ...p });
		await run(coord, "c", {
			action: "create",
			title: "Auth",
			rootBudgetLimit: 120_000,
			tickets: [{ ticketId: "T1", kind: "task", title: "T1" }],
		});
		await run(coord, "s1", {
			action: "spawn_member",
			memberId: "ro-scout",
			brief: "RO",
			currentTicketId: "T1",
		});
		await run(coord, "s2", {
			action: "spawn_member",
			memberId: "tainted-bot",
			brief: "T",
			currentTicketId: "T1",
		});
		await run(registerChild("sess-ro", "ro-scout", { exec: false }), "u1", {
			action: "update_member",
			status: "done",
		});
		await run(registerChild("sess-t", "tainted-bot", { exec: true, tainted: true }), "u2", {
			action: "update_member",
			status: "done",
		});
		expect(["ro-scout", "tainted-bot"].map((id) => db.getMember("p-auth", id)?.status)).toEqual([
			"done",
			"needs_review",
		]);
		expect(db.getTicket("p-auth", "T1")?.status).toBe("ready");
	});
});

it("documents rootBudgetLimit units and lifts 0 < rootBudgetLimit < 1000 so claim never deadlocks", async () => {
	expect(RESEARCH_PLAN_PARAMETERS.properties.rootBudgetLimit.description).toMatch(
		/Token budget ceiling.*Do NOT pass/,
	);
	await withDb("sqlite", "budget", async (db) => {
		const host = createFakeHost({ cwd: env.root, sessionId: "main-budget" });
		const tool = makeResearchPlanTool(host.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
		const create = (id: string, planId: string, rootBudgetLimit: number) =>
			exec(tool, host, id, {
				action: "create",
				planId,
				title: planId,
				rootBudgetLimit,
				tickets: [{ ticketId: "T1", kind: "task", title: "T1" }],
			});
		const lifted = await create("c-100", "plan-100", 100);
		const expectedMax = resolveEffectiveRunBudget().maxTokens;
		expect(db.getPlan("plan-100")?.rootBudgetLimit).toBe(expectedMax);
		expect(JSON.stringify(lifted.content)).toContain("Adjusted rootBudgetLimit from 100");
		expect(lifted.details).toMatchObject({
			rootBudgetLimitAdjusted: { requested: 100, effective: expectedMax },
		});
		db.transaction((tx) => tx.putPlan({ ...must(tx.getPlan("plan-100")), rootBudgetUsed: 123_451 }));
		const cl = await exec(tool, host, "cl", {
			action: "claim",
			planId: "plan-100",
			ticketId: "T1",
			claimerId: "ih-data-scout",
			attemptId: "att-1",
			reserveBudget: 20,
		});
		expect((cl.details as { ticket: { status: string } }).ticket.status).toBe("claimed");
		await create("c-0", "plan-zero", 0);
		await create("c-120k", "plan-120k", 120_000);
		expect([db.getPlan("plan-zero")?.rootBudgetLimit, db.getPlan("plan-120k")?.rootBudgetLimit]).toEqual([
			0, 120_000,
		]);
	});
});
