import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { writeRunRecord } from "../src/store/runs.js";
import { reconcileStaleWorkingMembers } from "../src/swarm/member-reconcile.js";
import { openPlanDb, type PlanDb } from "../src/swarm/plan-db.js";
import { type CreatePlanTicketInput, ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { putTicket } from "../src/swarm/scheduler-ops.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const NOW_MS = Date.parse("2026-12-24T02:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
const BRIEF = { goal: "G", scope: "S", acceptance: "A", verify: "V", report: "R" };
const ARTIFACTS = [{ path: "results/out.json", sha256: "a".repeat(64) }];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i593-sec-recheck-"));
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

function withDb<T>(fn: (db: PlanDb) => T, backend?: "jsonl" | "sqlite"): T {
	const db = openPlanDb({ agentDir: env.agentDir, ...(backend ? { backend } : {}) });
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

function writeStaticBot(id: string) {
	const md = `---\nid: ${id}\nname: ${id}\ndescription: Worker ${id}\ntools: read, write, bash\npermission: full\ncapabilities: { exec: true, egress: true }\n---\nYou are ${id}.\n`;
	writeFileSync(join(env.agentDir, "agents", `${id}.md`), md, "utf8");
}

function seedPlan(planId: string, tickets: readonly CreatePlanTicketInput[], backend?: "jsonl" | "sqlite") {
	withDb(
		(db) =>
			new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
				planId,
				swarmId: `swarm-${planId.replaceAll(":", "-")}`,
				title: `Plan ${planId}`,
				projectDir: env.root,
				rootBudgetLimit: 500_000,
				tickets,
			}),
		backend,
	);
}

const makeCtx = (sid: string) =>
	({
		cwd: env.root,
		hasUI: true,
		ui: { confirm: async () => true },
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => sid },
	}) as never;

const execPlan = (
	planTool: { execute: (...args: unknown[]) => Promise<unknown> },
	id: string,
	params: Record<string, unknown>,
	sid: string,
) => planTool.execute(id, params, undefined, undefined, makeCtx(sid));

function attachSpawner(
	host: ReturnType<typeof createFakeHost>,
	onPrompt: (sid: string, prompt: string) => Promise<void>,
) {
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				subscribe: () => () => undefined,
				prompt: (text: string) => onPrompt(req.runContext.sessionId, text),
				getLastAssistantText: () => "done",
			},
		});
	});
}

async function assertF1PostRunGuards(planTool: { execute: (...args: unknown[]) => Promise<unknown> }) {
	const submitS1 = (id: string, sid: string) =>
		execPlan(
			planTool,
			id,
			{ action: "submit_artifact", planId: "p-strict", ticketId: "S1", artifacts: ARTIFACTS },
			sid,
		);
	await expect(submitS1("r-art", "root-tainted")).rejects.toThrow(/review-blocked/u);
	await expect(
		execPlan(
			planTool,
			"r-pc",
			{ action: "submit_param_card", planId: "p-strict", ticketId: "PC1", card: {} },
			"root-tainted",
		),
	).rejects.toThrow(/Blocked: tainted session/u);
	getRuntimeState().sessionIdentities.set("clean-child", {
		botId: "analysis",
		isChild: true,
		bot: { capabilities: { exec: true, egress: true } } as never,
	});
	await expect(submitS1("cc-blk", "clean-child")).rejects.toThrow(/review-blocked/u);
	withDb((db) => {
		expect(db.getMember("p-strict", "analysis")?.status).toBe("needs_review");
		expect(db.getMember("p-strict", "analysis")?.autoSettleBlocked).toBe(true);
		expect(db.getTicket("p-strict", "S1")?.status).toBe("running");
		expect(db.getTicket("p-strict", "S2")?.status).toBe("pending");
	});
	await submitS1("coord-art", "clean-coord");
	withDb((db) => {
		expect(db.getTicket("p-strict", "S1")?.status).toBe("done");
		expect(db.getTicket("p-strict", "S2")?.status).toBe("ready");
	});
}

it("F1: blocks tainted root and child from bypassing allowTainted=false via submit_artifact/submit_param_card", async () => {
	writeStaticBot("analysis");
	seedPlan("p-strict", [
		{ ticketId: "S1", kind: "task", title: "Strict clean", botId: "analysis", allowTainted: false },
		{
			ticketId: "S2",
			kind: "task",
			title: "Downstream clean",
			botId: "analysis",
			deps: ["S1"],
			allowTainted: false,
		},
		{ ticketId: "PC1", kind: "param_card", title: "Clean params", botId: "analysis", allowTainted: false },
	]);
	const host = createFakeHost({ cwd: env.root });
	piBots(host.pi);
	const subagentTool = must(host.tools.get("subagent"));
	const planTool = must(host.tools.get("research_plan"));

	const childErrors: string[] = [];
	attachSpawner(host, async (sid) => {
		for (const [action, ticketId] of [
			["submit_artifact", "S1"],
			["submit_param_card", "PC1"],
		] as const) {
			try {
				await execPlan(
					planTool,
					`c-${action}`,
					{ action, planId: "p-strict", ticketId, artifacts: ARTIFACTS, summary: "bypass" },
					sid,
				);
			} catch (err) {
				childErrors.push(`${action}:${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await reportSuccess(host.pi, sid, "done");
	});

	getRuntimeState().sessionIdentities.set("root-tainted", {
		botId: "main",
		isChild: false,
		tainted: true,
		taintSources: ["pdf:malicious.pdf"],
	});
	await subagentTool.execute(
		"run-s1",
		{ bot: "analysis", task: "Run S1", planId: "p-strict", ticketId: "S1", brief: BRIEF },
		undefined,
		undefined,
		makeCtx("root-tainted"),
	);

	expect(childErrors).toHaveLength(2);
	expect(childErrors[0]).toContain("review-blocked");
	expect(childErrors[1]).toContain('claimed by "unclaimed"');
	await assertF1PostRunGuards(planTool);
});

it("F2-2A: prevents JSONL memberKey collisions between study/analysis:t1 and study:analysis/t1", () => {
	seedPlan("study", [{ ticketId: "t1", kind: "task", title: "T1", botId: "analysis" }], "jsonl");
	seedPlan("study:analysis", [{ ticketId: "x1", kind: "task", title: "X1", botId: "t1" }], "jsonl");
	withDb((db) => {
		const base = {
			displayName: "d",
			roleSummary: "r",
			brief: "b",
			ephemeral: false,
			status: "working" as const,
			capabilities: { exec: true, egress: true },
			spawnedAt: NOW_ISO,
			updatedAt: NOW_ISO,
		};
		db.putMember("study", {
			...base,
			memberId: "analysis:t1",
			presetBotId: "analysis",
			currentTicketId: "t1",
		});
		db.putMember("study:analysis", { ...base, memberId: "t1", currentTicketId: "x1" });
		expect(db.listMembers("study").map((m) => m.memberId)).toEqual(["analysis:t1"]);
		expect(db.getMember("study", "analysis:t1")?.currentTicketId).toBe("t1");
		expect(db.listMembers("study:analysis").map((m) => m.memberId)).toEqual(["t1"]);
		expect(db.getMember("study:analysis", "t1")?.currentTicketId).toBe("x1");
	}, "jsonl");
});

it("F2-2B: allows parallel composite child to mutate its own ticket/member while blocking sibling access", async () => {
	writeStaticBot("analysis");
	seedPlan("p-par", [
		{ ticketId: "T1", kind: "task", title: "Task 1", botId: "analysis" },
		{ ticketId: "T2", kind: "task", title: "Task 2", botId: "analysis" },
	]);
	const host = createFakeHost({ cwd: env.root });
	piBots(host.pi);
	const subagentTool = must(host.tools.get("subagent"));
	const planTool = must(host.tools.get("research_plan"));
	const siblingErrors: string[] = [];
	const selfResults: string[] = [];

	attachSpawner(host, async (sid, prompt) => {
		const own = prompt.includes("GOAL_T1") ? "T1" : "T2";
		const other = own === "T1" ? "T2" : "T1";
		await execPlan(
			planTool,
			`u-${own}`,
			{ action: "update_member", planId: "p-par", roleSummary: `work ${own}` },
			sid,
		);
		await execPlan(
			planTool,
			`a-${own}`,
			{
				action: "submit_artifact",
				planId: "p-par",
				ticketId: own,
				artifacts: ARTIFACTS,
				summary: `done ${own}`,
			},
			sid,
		);
		selfResults.push(own);
		for (const call of [
			{ action: "submit_artifact", planId: "p-par", ticketId: other, artifacts: ARTIFACTS },
			{ action: "update_member", planId: "p-par", memberId: `analysis:${other}`, roleSummary: "hijack" },
		]) {
			try {
				await execPlan(planTool, `b-${own}-${call.action}`, call, sid);
			} catch (err) {
				siblingErrors.push(`${own}->${other}:${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await reportSuccess(host.pi, sid, `ok-${own}`);
	});

	const parRes = await subagentTool.execute(
		"par-run",
		{
			mode: "parallel",
			planId: "p-par",
			tasks: [
				{ bot: "analysis", task: "GOAL_T1", ticketId: "T1", brief: { ...BRIEF, goal: "GOAL_T1" } },
				{ bot: "analysis", task: "GOAL_T2", ticketId: "T2", brief: { ...BRIEF, goal: "GOAL_T2" } },
			],
		},
		undefined,
		undefined,
		makeCtx("coord-par"),
	);

	expect(selfResults.sort(), JSON.stringify(parRes)).toEqual(["T1", "T2"]);
	expect(siblingErrors).toHaveLength(4);
	expect(siblingErrors.every((msg) => msg.includes("Blocked: child session"))).toBe(true);
	withDb((db) => {
		for (const tid of ["T1", "T2"]) {
			expect(db.getTicket("p-par", tid)?.status).toBe("done");
			expect(db.getMember("p-par", `analysis:${tid}`)?.roleSummary).toBe(`work ${tid}`);
		}
	});
});

it("F2-2C: suppresses blind review failure summaries for composite members on update_member and reconcile", async () => {
	seedPlan("p-blind", [
		{ ticketId: "T1", kind: "task", title: "Public 1", botId: "review" },
		{ ticketId: "T2", kind: "task", title: "Public 2", botId: "review" },
		{ ticketId: "R1", kind: "blind_review", title: "Blind", botId: "review", blindVisibility: "isolated" },
	]);
	const secret = "TOP_SECRET_BLIND_REVIEW_FINDINGS";
	withDb((db) => {
		db.transaction((tx) => {
			for (const n of ["1", "2"]) {
				const ticket = must(tx.getTicket("p-blind", `T${n}`));
				putTicket(tx, ticket, { status: "running", claimedBy: `review:T${n}` }, NOW_ISO);
				tx.putMember("p-blind", {
					memberId: `review:T${n}`,
					displayName: "review",
					roleSummary: "reviewer",
					brief: "b",
					ephemeral: false,
					presetBotId: "review",
					status: "working",
					capabilities: { exec: false, egress: false },
					currentTicketId: `T${n}`,
					childSessionId: `s-t${n}`,
					spawnedAt: NOW_ISO,
					updatedAt: NOW_ISO,
				});
			}
		});
	});
	const host = createFakeHost({ cwd: env.root });
	piBots(host.pi);
	await execPlan(
		must(host.tools.get("research_plan")),
		"fail-t1",
		{ action: "update_member", planId: "p-blind", memberId: "review:T1", status: "failed", summary: secret },
		"coord-blind",
	);
	writeRunRecord(
		{
			v: 1,
			runId: "run-t2",
			rootRunId: "root-t2",
			sessionId: "s-t2",
			parentSessionId: "coord-blind",
			dispatchId: "disp-t2",
			from: "main",
			to: "review",
			planId: "p-blind",
			depth: 1,
			round: 1,
			status: "failed",
			summary: secret,
			startedAt: NOW_ISO,
			updatedAt: NOW_ISO,
			finishedAt: NOW_ISO,
		},
		env.agentDir,
	);
	withDb((db) => {
		reconcileStaleWorkingMembers(db, "p-blind", env.agentDir);
		for (const tid of ["T1", "T2"]) {
			expect(db.getTicket("p-blind", tid)?.status).toBe("failed");
			expect(db.getTicket("p-blind", tid)?.summary ?? "").not.toContain(secret);
		}
	});
});
