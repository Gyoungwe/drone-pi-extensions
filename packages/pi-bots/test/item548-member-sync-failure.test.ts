import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createEphemeralMemberSync } from "../src/swarm/swarm-board-db.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { createFakeHost, must } from "./fake-host.js";

const env = { root: "", agentDir: "", prevAgentDir: undefined as string | undefined };
const MEMBER = "busco-qc";
const PLAN = "plan-sync-fail";

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i548-sync-"));
	env.agentDir = join(env.root, "agent-home");
	mkdirSync(join(env.agentDir, "agents"), { recursive: true });
	env.prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = env.agentDir;
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const scheduler = new ResearchPlanScheduler({ db, now: () => 1_700_000_000_000 });
		scheduler.createPlan({
			planId: PLAN,
			swarmId: "swarm-sync",
			title: "Member sync failure",
			rootBudgetLimit: 100,
			tickets: [{ ticketId: "t-claimed", kind: "task", title: "Claimed step", botId: MEMBER }],
		});
		scheduler.claimTicket(PLAN, "t-claimed", MEMBER, "att-1");
	} finally {
		db.close();
	}
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	if (env.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = env.prevAgentDir;
	rmSync(env.root, { recursive: true, force: true });
});

function ledger(sql: string) {
	const raw = new DatabaseSync(join(env.agentDir, "pi-bots", "plans.sqlite"));
	try {
		raw.exec(sql);
	} finally {
		raw.close();
	}
}

function readState() {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return { member: db.getMember(PLAN, MEMBER)?.status, ticket: must(db.getTicket(PLAN, "t-claimed")) };
	} finally {
		db.close();
	}
}

async function runCrashingMember() {
	const host = createFakeHost({ cwd: env.root, sessionId: "sess-main-1", hasUI: false });
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					throw new Error("child crashed: OOM");
				},
			},
		});
	});
	const tool = makeSubagentTool(host.pi, { ephemeralMemberSync: createEphemeralMemberSync(env.agentDir) });
	const result = await tool.execute(
		"t-eph",
		{
			ephemeralRole: {
				id: MEMBER,
				name: "BUSCO QC",
				brief: "Own runs/busco/.",
				planId: PLAN,
				ticketId: "t-claimed",
			},
			task: "Run",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	return { host, result };
}

it("surfaces a rejected member-finish transaction and recovers the held step on the next scheduling call", async () => {
	// Stand-in for a busy/locked ledger: the finish transaction is rejected after busy_timeout gives up.
	ledger(
		"CREATE TRIGGER reject_board_post BEFORE INSERT ON swarm_board_posts BEGIN SELECT RAISE(ABORT, 'database is locked'); END;",
	);
	const { host, result } = await runCrashingMember();
	expect(result.isError).toBe(true);
	expect((result.details as { memberSyncError?: string }).memberSyncError).toMatch(/database is locked/);
	expect(JSON.stringify(result.content)).toMatch(/database is locked/);
	expect(readState().ticket).toMatchObject({ status: "claimed", claimedBy: MEMBER });

	ledger("DROP TRIGGER reject_board_post;");
	const planTool = makeResearchPlanTool(host.pi, { agentDir: env.agentDir });
	await planTool.execute("plan-status", { action: "status", planId: PLAN }, undefined, undefined, host.ctx);
	const state = readState();
	expect(state.member).toBe("failed");
	expect(state.ticket).toMatchObject({ status: "failed" });
});

it("keeps the deferred finish and reports it while the ledger still rejects it", async () => {
	ledger(
		"CREATE TRIGGER reject_board_post BEFORE INSERT ON swarm_board_posts BEGIN SELECT RAISE(ABORT, 'database is locked'); END;",
	);
	const { host } = await runCrashingMember();
	const planTool = makeResearchPlanTool(host.pi, { agentDir: env.agentDir });
	const status = await planTool.execute(
		"s1",
		{ action: "status", planId: PLAN },
		undefined,
		undefined,
		host.ctx,
	);
	expect((status.details as { memberSyncErrors?: string[] }).memberSyncErrors?.join("\n")).toMatch(
		/busco-qc.*database is locked/,
	);
	expect(readState().ticket.status).toBe("claimed");

	ledger("DROP TRIGGER reject_board_post;");
	const after = await planTool.execute(
		"s2",
		{ action: "status", planId: PLAN },
		undefined,
		undefined,
		host.ctx,
	);
	expect((after.details as { memberSyncErrors?: string[] }).memberSyncErrors).toBeUndefined();
	expect(readState().ticket.status).toBe("failed");
});
