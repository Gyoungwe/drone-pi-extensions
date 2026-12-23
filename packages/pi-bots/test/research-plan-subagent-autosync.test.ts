import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS, CHILD_WAKEUP_CUSTOM_TYPE } from "../src/events.js";
import piBots from "../src/index.js";
import {
	armBatchBarrier,
	createBatchBarrier,
	recordBatchMemberSnapshot,
	resetBatchBarriersForTests,
} from "../src/runtime/batch-barrier.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb, type PlanDb } from "../src/swarm/plan-db.js";
import { type CreatePlanTicketInput, ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const NOW_MS = Date.parse("2026-12-24T01:00:00.000Z");
const BRIEF = { goal: "G", scope: "S", acceptance: "A", verify: "V", report: "R" };
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	resetBatchBarriersForTests();
	env.root = mkdtempSync(join(tmpdir(), "i593-tr5-tr6-"));
	env.agentDir = join(env.root, "agent");
	mkdirSync(join(env.agentDir, "agents"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", env.agentDir);
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	resetBatchBarriersForTests();
	vi.unstubAllEnvs();
	rmSync(env.root, { recursive: true, force: true });
});

function withDb<T>(fn: (db: PlanDb) => T): T {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

function writeStaticBot(...botIds: string[]) {
	for (const botId of botIds) {
		writeFileSync(
			join(env.agentDir, "agents", `${botId}.md`),
			`---\nid: ${botId}\nname: ${botId}\ndescription: Worker ${botId}\ntools: read, write, bash\npermission: full\ncapabilities:\n  exec: true\n  egress: true\n---\nYou are ${botId}.\n`,
			"utf8",
		);
	}
}

function seedPlan(planId: string, tickets: readonly CreatePlanTicketInput[], projectDir = env.root) {
	withDb((db) =>
		new ResearchPlanScheduler({ db, projectDir, now: () => NOW_MS }).createPlan({
			planId,
			swarmId: `swarm-${planId}`,
			title: `Plan ${planId}`,
			projectDir,
			rootBudgetLimit: 500_000,
			tickets,
		}),
	);
}

function attachMockSpawner(
	host: ReturnType<typeof createFakeHost>,
	onPrompt?: (sessionId: string, botId: string) => Promise<void> | void,
) {
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string; botId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				subscribe: () => () => undefined,
				prompt: async () => {
					if (onPrompt) return onPrompt(req.runContext.sessionId, req.runContext.botId);
					await reportSuccess(host.pi, req.runContext.sessionId, `${req.runContext.botId} finished`);
				},
				getLastAssistantText: () => `${req.runContext.botId} finished`,
			},
		});
	});
}

it("1. inherits top-level planId across parallel/chain tasks and auto-binds single active plan (fail-closed on multiple)", async () => {
	writeStaticBot("literature", "analysis");
	seedPlan("p-auto", [
		{ ticketId: "T1", kind: "task", title: "Lit", botId: "literature" },
		{ ticketId: "T2", kind: "task", title: "Ana", botId: "analysis" },
	]);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-auto" });
	piBots(host.pi);
	attachMockSpawner(host);
	const subagent = must(host.tools.get("subagent"), "subagent");

	const res = await subagent.execute(
		"auto-1",
		{
			mode: "parallel",
			waitMode: "sync",
			tasks: [
				{ bot: "literature", task: "Search papers", brief: BRIEF },
				{ bot: "analysis", task: "Run DE", brief: BRIEF },
			],
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(res.isError).toBeUndefined();
	withDb((db) => {
		expect(db.getTicket("p-auto", "T1")?.status).toBe("done");
		expect(db.getTicket("p-auto", "T2")?.status).toBe("done");
		expect(db.getPlan("p-auto")?.status).toBe("completed");
	});

	// Two active plans in same cwd -> fail-closed when planId omitted; top-level planId settles p-amb-b only.
	seedPlan("p-amb-a", [{ ticketId: "TA", kind: "task", title: "A", botId: "analysis" }]);
	seedPlan("p-amb-b", [{ ticketId: "TB", kind: "task", title: "B", botId: "analysis" }]);
	await subagent.execute(
		"amb-omit",
		{ mode: "single", waitMode: "sync", bot: "analysis", task: "No planId", brief: BRIEF },
		undefined,
		undefined,
		host.ctx,
	);
	withDb((db) => {
		expect(db.getTicket("p-amb-a", "TA")?.status).toBe("ready");
		expect(db.getTicket("p-amb-b", "TB")?.status).toBe("ready");
	});

	await subagent.execute(
		"amb-top",
		{
			mode: "parallel",
			waitMode: "sync",
			planId: "p-amb-b",
			budget: { maxPairRounds: 10 },
			tasks: [{ bot: "analysis", task: "With top planId", brief: BRIEF }],
		},
		undefined,
		undefined,
		host.ctx,
	);
	withDb((db) => {
		expect(db.getTicket("p-amb-a", "TA")?.status).toBe("ready");
		expect(db.getTicket("p-amb-b", "TB")?.status).toBe("done");
		expect(db.getPlan("p-amb-b")?.status).toBe("completed");
	});
});

it("2. atomically advances ready ticket to running with progress board post on start", async () => {
	writeStaticBot("analysis");
	seedPlan("p-start", [{ ticketId: "T1", kind: "task", title: "Run QC", botId: "analysis" }]);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-start" });
	piBots(host.pi);
	let observed: { status?: string; claimedBy?: string; post?: string } = {};
	attachMockSpawner(host, async (sessionId) => {
		observed = withDb((db) => ({
			status: db.getTicket("p-start", "T1")?.status,
			claimedBy: db.getTicket("p-start", "T1")?.claimedBy,
			post: db.listBoardPosts("p-start").find((p) => p.kind === "progress" && p.ticketId === "T1")?.text,
		}));
		await reportSuccess(host.pi, sessionId, "QC passed");
	});
	const subagent = must(host.tools.get("subagent"), "subagent");
	await subagent.execute(
		"start-1",
		{ bot: "analysis", planId: "p-start", ticketId: "T1", task: "Run QC", brief: BRIEF, waitMode: "sync" },
		undefined,
		undefined,
		host.ctx,
	);
	expect(observed).toMatchObject({ status: "running", claimedBy: "analysis" });
	expect(observed.post).toContain("@analysis started T1");
	withDb((db) => {
		expect(db.getTicket("p-start", "T1")?.status).toBe("done");
		expect(db.getTicket("p-start", "T1")?.artifactDigests.length).toBeGreaterThan(0);
	});
});

it("3. isolates concurrent same-type static bots via analysis:T1 / analysis:T2 and blocks same-ticket collision", async () => {
	writeStaticBot("analysis");
	seedPlan("p-conc", [
		{ ticketId: "T1", kind: "task", title: "Cohort 1", botId: "analysis" },
		{ ticketId: "T2", kind: "task", title: "Cohort 2", botId: "analysis" },
	]);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-conc" });
	piBots(host.pi);
	attachMockSpawner(host, async (sessionId) => {
		await new Promise((r) => setTimeout(r, 15));
		await reportSuccess(host.pi, sessionId, "Cohort done");
	});
	const subagent = must(host.tools.get("subagent"), "subagent");
	const res = await subagent.execute(
		"conc-ok",
		{
			mode: "parallel",
			waitMode: "sync",
			planId: "p-conc",
			tasks: [
				{ bot: "analysis", ticketId: "T1", task: "Run C1", brief: BRIEF },
				{ bot: "analysis", ticketId: "T2", task: "Run C2", brief: BRIEF },
			],
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect((res.details as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual([
		"completed",
		"completed",
	]);
	withDb((db) => {
		expect(db.getMember("p-conc", "analysis:T1")).toMatchObject({ status: "done", presetBotId: "analysis" });
		expect(db.getMember("p-conc", "analysis:T2")).toMatchObject({ status: "done", presetBotId: "analysis" });
		expect(db.getPlan("p-conc")?.status).toBe("completed");
	});

	seedPlan("p-same", [{ ticketId: "T1", kind: "task", title: "Single", botId: "analysis" }]);
	const resSame = await subagent.execute(
		"conc-same",
		{
			mode: "parallel",
			waitMode: "sync",
			planId: "p-same",
			budget: { maxPairRounds: 10 },
			tasks: [
				{ bot: "analysis", ticketId: "T1", task: "Dup A", brief: BRIEF },
				{ bot: "analysis", ticketId: "T1", task: "Dup B", brief: BRIEF },
			],
		},
		undefined,
		undefined,
		host.ctx,
	);
	const sameRuns = (resSame.details as { runs: Array<{ status: string; error?: string }> }).runs;
	expect(sameRuns.map((r) => r.status).sort()).toEqual(["completed", "failed"]);
	expect(sameRuns.find((r) => r.status === "failed")?.error).toMatch(/active dispatch/i);
});

it("4. tainted root session syncs 3 parallel tasks with monotonic taint (allowTainted settles; clean gate goes needs_review)", async () => {
	writeStaticBot("literature", "analysis", "review");
	seedPlan("p-taint-allow", [
		{ ticketId: "T1", kind: "task", title: "Lit", botId: "literature", allowTainted: true },
		{ ticketId: "T2", kind: "task", title: "Ana", botId: "analysis", allowTainted: true },
		{ ticketId: "T3", kind: "task", title: "Rev", botId: "review", allowTainted: true },
		{ ticketId: "T4", kind: "task", title: "Downstream", deps: ["T1", "T2", "T3"] },
	]);
	seedPlan("p-taint-strict", [
		{ ticketId: "S1", kind: "task", title: "Strict Clean", botId: "analysis", allowTainted: false },
	]);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-tainted" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("main-tainted", {
		botId: "main",
		isChild: false,
		tainted: true,
		taintSources: ["pdf:paper.pdf"],
	});
	attachMockSpawner(host);
	const subagent = must(host.tools.get("subagent"), "subagent");

	await subagent.execute(
		"t-allow",
		{
			mode: "parallel",
			waitMode: "sync",
			planId: "p-taint-allow",
			tasks: [
				{ bot: "literature", task: "Lit", brief: BRIEF },
				{ bot: "analysis", task: "Ana", brief: BRIEF },
				{ bot: "review", task: "Rev", brief: BRIEF },
			],
		},
		undefined,
		undefined,
		host.ctx,
	);
	withDb((db) => {
		for (const id of ["T1", "T2", "T3"]) {
			expect(db.getTicket("p-taint-allow", id)).toMatchObject({ status: "done", tainted: true });
			expect(db.getTicket("p-taint-allow", id)?.taintSources).toContain("pdf:paper.pdf");
		}
		expect(db.getTicket("p-taint-allow", "T4")).toMatchObject({ status: "ready", tainted: true });
		expect(db.listBoardPosts("p-taint-allow").filter((p) => p.kind === "handoff")).toHaveLength(3);
	});

	await subagent.execute(
		"t-strict",
		{
			bot: "analysis",
			planId: "p-taint-strict",
			ticketId: "S1",
			task: "Strict",
			brief: BRIEF,
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	withDb((db) => {
		expect(db.getMember("p-taint-strict", "analysis")).toMatchObject({
			status: "needs_review",
			autoSettleBlocked: true,
			tainted: true,
		});
		expect(db.getTicket("p-taint-strict", "S1")).toMatchObject({ status: "running", tainted: false });
	});
});

it("5. standalone CLI batch-barrier sends drone:child-wakeup/v1 custom message and skips when hostManaged", () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-cli" });
	createBatchBarrier({
		batchId: "batch-cli-1",
		parentSessionId: "main-cli",
		pi: host.pi,
		botIds: ["analysis", "literature"],
		hostManaged: false,
	});
	armBatchBarrier("batch-cli-1");
	recordBatchMemberSnapshot("batch-cli-1", 0, {
		runId: "r1",
		botId: "analysis",
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		summary: "DESeq2 done",
	});
	recordBatchMemberSnapshot("batch-cli-1", 1, {
		runId: "r2",
		botId: "literature",
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		summary: "Lit done",
	});
	expect(host.userMessages).toHaveLength(0);
	expect(host.customMessages).toEqual([
		expect.objectContaining({
			message: expect.objectContaining({
				customType: CHILD_WAKEUP_CUSTOM_TYPE,
				display: false,
				details: expect.objectContaining({
					v: 1,
					kind: "batch",
					batchId: "batch-cli-1",
					outcome: "all_settled",
					settledCount: 2,
					expectedCount: 2,
				}),
			}),
			options: { triggerTurn: true, deliverAs: "followUp" },
		}),
	]);

	const hostManaged = createFakeHost({ cwd: env.root, sessionId: "main-drone" });
	createBatchBarrier({
		batchId: "batch-host-1",
		parentSessionId: "main-drone",
		pi: hostManaged.pi,
		botIds: ["analysis"],
		hostManaged: true,
	});
	armBatchBarrier("batch-host-1");
	recordBatchMemberSnapshot("batch-host-1", 0, {
		runId: "r3",
		botId: "analysis",
		state: "finished",
		status: "completed",
		outcome: "succeeded",
	});
	expect(hostManaged.userMessages).toHaveLength(0);
	expect(hostManaged.customMessages).toHaveLength(0);
});
