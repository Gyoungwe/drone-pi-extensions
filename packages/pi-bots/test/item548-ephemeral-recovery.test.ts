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
import { makeBotReportDoneTool } from "../src/tools/bot-receipt-tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { createFakeHost, must } from "./fake-host.js";

const env = { root: "", agentDir: "", prevAgentDir: undefined as string | undefined };
const MEMBER = "busco-qc";
const PLAN = "plan-eph";

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i548-eph-"));
	env.agentDir = join(env.root, "agent-home");
	mkdirSync(join(env.agentDir, "agents"), { recursive: true });
	env.prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = env.agentDir;
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const scheduler = new ResearchPlanScheduler({ db, now: () => 1_700_000_000_000 });
		scheduler.createPlan({
			planId: PLAN,
			swarmId: "swarm-eph",
			title: "Ephemeral recovery",
			rootBudgetLimit: 100,
			tickets: [
				{ ticketId: "t-claimed", kind: "task", title: "Claimed step", botId: MEMBER },
				{ ticketId: "t-running", kind: "task", title: "Running step", botId: MEMBER },
				{ ticketId: "t-other", kind: "task", title: "Other member step", botId: "other" },
			],
		});
		scheduler.claimTicket(PLAN, "t-claimed", MEMBER, "att-1");
		scheduler.claimTicket(PLAN, "t-running", MEMBER, "att-2");
		scheduler.claimTicket(PLAN, "t-other", "other", "att-3");
		db.upsertTicket({ ...must(db.getTicket(PLAN, "t-running")), status: "running" });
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

function startMember() {
	const host = createFakeHost({ cwd: env.root, sessionId: "sess-main-1" });
	const built = buildEphemeralBotDefinition({
		ephemeralRole: {
			id: MEMBER,
			name: "BUSCO QC",
			brief: "Own runs/busco/.",
			planId: PLAN,
			ticketId: "t-claimed",
		},
		ctx: host.ctx,
	});
	const sync = createEphemeralMemberSync(env.agentDir);
	sync.onStart(built);
	return { built, sync };
}

function readState() {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const ticket = (id: string) => must(db.getTicket(PLAN, id));
		return {
			member: db.getMember(PLAN, MEMBER)?.status,
			claimed: ticket("t-claimed"),
			running: ticket("t-running"),
			other: ticket("t-other"),
		};
	} finally {
		db.close();
	}
}

it("releases every claimed/running step back to ready when the member is aborted", () => {
	const { built, sync } = startMember();
	sync.onFinish(built, { status: "aborted", text: "user abort" });
	const state = readState();
	expect(state.member).toBe("stopped");
	for (const t of [state.claimed, state.running]) {
		expect(t.status).toBe("ready");
		expect(t.claimedBy).toBeUndefined();
		expect(t.attemptId).toBeUndefined();
	}
	expect(state.other).toMatchObject({ status: "claimed", claimedBy: "other" });
});

it("marks the member's held steps failed when the member crashes", () => {
	const { built, sync } = startMember();
	sync.onFinish(built, { status: "failed", text: "child crashed: OOM" });
	const state = readState();
	expect(state.member).toBe("failed");
	expect(state.claimed).toMatchObject({ status: "failed", summary: "child crashed: OOM" });
	expect(state.running).toMatchObject({ status: "failed", summary: "child crashed: OOM" });
	expect(state.other.status).toBe("claimed");
});

it("rolls back member status and step recovery together when the transaction fails midway", () => {
	const { built, sync } = startMember();
	const raw = new DatabaseSync(join(env.agentDir, "pi-bots", "plans.sqlite"));
	raw.exec(
		"CREATE TRIGGER fail_board_post BEFORE INSERT ON swarm_board_posts BEGIN SELECT RAISE(ABORT, 'board write failed'); END;",
	);
	raw.close();
	expect(() => sync.onFinish(built, { status: "aborted" })).toThrow(/board write failed/);
	const state = readState();
	expect(state.member).toBe("working");
	expect(state.claimed).toMatchObject({ status: "running", claimedBy: MEMBER, attemptId: "att-1" });
	expect(state.running).toMatchObject({ status: "running", claimedBy: MEMBER, attemptId: "att-2" });
});

it("keeps dispatching when ephemeralMemberSync hooks throw", async () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "sess-main-1", hasUI: false });
	const reportDone = makeBotReportDoneTool(host.pi);
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const ev = raw as { reply?: (v: unknown) => void };
		ev.reply?.({
			session: {
				sessionId: "child-sess-1",
				prompt: async () => {
					const child = createFakeHost({ cwd: env.root, sessionId: "child-sess-1" });
					await reportDone.execute(
						"rep-1",
						{ outcome: "done", summary: "BUSCO done" },
						undefined,
						undefined,
						child.ctx,
					);
				},
				getLastAssistantText: () => "BUSCO done",
				dispose: async () => undefined,
			},
		});
	});
	const calls: string[] = [];
	const tool = makeSubagentTool(host.pi, {
		ephemeralMemberSync: {
			onStart: () => {
				calls.push("start");
				throw new Error("database is locked");
			},
			onFinish: () => {
				calls.push("finish");
				throw new Error("database is locked");
			},
		},
	});
	const result = await tool.execute(
		"t-eph",
		{
			ephemeralRole: { id: MEMBER, name: "BUSCO QC", brief: "Own runs/busco/." },
			task: "Run",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(calls).toEqual(["start", "finish"]);
	expect(JSON.stringify(result.content)).toContain("BUSCO done");
	expect((result.details as { memberSyncError?: string }).memberSyncError).toBe(
		"database is locked; database is locked",
	);
});
