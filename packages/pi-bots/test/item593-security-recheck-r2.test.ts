import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { prepareOwnedWithBudgetExtension } from "../src/runtime/dispatch-access.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getOrCreateRootCounters, getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb, type PlanDb } from "../src/swarm/plan-db.js";
import { type CreatePlanTicketInput, ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import type { BotDefinition } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const NOW_MS = Date.parse("2026-12-24T02:20:00.000Z");
const BRIEF = { goal: "G", scope: "S", acceptance: "A", verify: "V", report: "R" };
const ARTIFACTS = [{ path: "results/out.json", sha256: "b".repeat(64) }];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i593-sec-r2-"));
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

function withDb<T>(fn: (db: PlanDb) => T): T {
	const db = openPlanDb({ agentDir: env.agentDir });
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

function seedPlan(planId: string, tickets: readonly CreatePlanTicketInput[]) {
	withDb((db) =>
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId,
			swarmId: `swarm-${planId}`,
			title: `Plan ${planId}`,
			projectDir: env.root,
			rootBudgetLimit: 500_000,
			tickets,
		}),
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
	onPrompt: (sid: string, text: string, runCtx: Record<string, unknown>) => Promise<void>,
) {
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: Record<string, unknown>; reply: (v: unknown) => void };
		const sid = String(req.runContext.sessionId);
		req.reply({
			session: {
				sessionId: sid,
				subscribe: () => () => undefined,
				prompt: (text: string) => onPrompt(sid, text, req.runContext),
				getLastAssistantText: () => "done",
			},
		});
	});
}

const FAKE_BOT = {
	id: "analysis",
	capabilities: { exec: true, egress: true },
	permission: "full",
	calls: [],
	tools: [],
	skills: [],
	extensions: [],
	mcpServers: [],
	memoryAccess: {},
	schedule: [],
	enabled: true,
	prompt: "p",
	sourceKind: "user",
	sourcePath: "a.md",
	sha256: "x",
	bundled: false,
	bundledVerified: false,
	idDerived: false,
	name: "analysis",
	description: "d",
} as BotDefinition;

async function assertAdv1BudgetBlocked(host: ReturnType<typeof createFakeHost>) {
	const extSpy = vi.fn();
	host.pi.events.on(BOT_EVENTS.budgetExtend, extSpy);
	getOrCreateRootCounters("root-adv1-ext").totalTokens = 999_999;
	await expect(
		prepareOwnedWithBudgetExtension({
			pi: host.pi,
			ctx: makeCtx("root-adv1"),
			targetBot: FAKE_BOT,
			task: "over budget",
			brief: BRIEF,
			rootRunId: "root-adv1-ext",
			budget: { maxTotalRuns: 5, maxParallelPerParent: 2, maxPairRounds: 2, maxTokens: 100 },
		}),
	).rejects.toThrow(/Token budget exceeded/i);
	expect(extSpy).not.toHaveBeenCalled();
}

it("Adv1: inherits SessionIdentityState taint and parentTainted on unbound subagent and blocks budget extension", async () => {
	writeStaticBot("analysis");
	seedPlan("p-adv1", [
		{ ticketId: "S1", kind: "task", title: "Strict 1", botId: "analysis", allowTainted: false },
		{ ticketId: "S2", kind: "task", title: "Strict 2", botId: "analysis", allowTainted: false },
	]);
	const host = createFakeHost({ cwd: env.root });
	piBots(host.pi);
	const subagentTool = must(host.tools.get("subagent"));
	const planTool = must(host.tools.get("research_plan"));

	const observed: Record<string, unknown>[] = [];
	const childErrors: string[] = [];
	attachSpawner(host, async (sid, _text, runCtx) => {
		observed.push({ ...runCtx });
		try {
			await execPlan(planTool, "claim-s1", { action: "claim", planId: "p-adv1", ticketId: "S1" }, sid);
		} catch (err) {
			childErrors.push(err instanceof Error ? err.message : String(err));
		}
		await reportSuccess(host.pi, sid, "done");
	});

	getRuntimeState().sessionIdentities.set("root-adv1", {
		botId: "main",
		isChild: false,
		tainted: true,
		taintSources: ["pdf:malicious.pdf"],
	});
	await subagentTool.execute(
		"unbound-tainted",
		{ bot: "analysis", task: "Try claim S1", brief: BRIEF },
		undefined,
		undefined,
		makeCtx("root-adv1"),
	);

	expect(observed[0]).toMatchObject({
		tainted: true,
		parentTainted: true,
		taintSources: ["pdf:malicious.pdf"],
	});
	expect(childErrors[0]).toMatch(/Blocked: tainted session/u);
	withDb((db) => {
		expect(db.getTicket("p-adv1", "S1")).toMatchObject({ status: "ready", tainted: false });
	});
	await assertAdv1BudgetBlocked(host);
});

it("Adv2: blocks tainted root from unbinding currentTicketId and keeps parentTainted child blocked even if unbound", async () => {
	writeStaticBot("analysis");
	seedPlan("p-adv2", [
		{ ticketId: "S1", kind: "task", title: "Strict S1", botId: "analysis", allowTainted: false },
		{
			ticketId: "S2",
			kind: "task",
			title: "Downstream S2",
			botId: "analysis",
			deps: ["S1"],
			allowTainted: false,
		},
	]);
	const host = createFakeHost({ cwd: env.root });
	piBots(host.pi);
	const subagentTool = must(host.tools.get("subagent"));
	const planTool = must(host.tools.get("research_plan"));

	const errors: string[] = [];
	attachSpawner(host, async (sid) => {
		try {
			await execPlan(
				planTool,
				"root-unbind",
				{ action: "update_member", planId: "p-adv2", memberId: "analysis", currentTicketId: "" },
				"root-adv2",
			);
		} catch (err) {
			errors.push(`unbind:${err instanceof Error ? err.message : String(err)}`);
		}
		// Simulate state tampering that removes member.currentTicketId while child is running.
		withDb((db) => {
			const m = must(db.getMember("p-adv2", "analysis"));
			db.putMember("p-adv2", { ...m, currentTicketId: undefined });
		});
		try {
			await execPlan(
				planTool,
				"child-submit",
				{ action: "submit_artifact", planId: "p-adv2", ticketId: "S1", artifacts: ARTIFACTS },
				sid,
			);
		} catch (err) {
			errors.push(`submit:${err instanceof Error ? err.message : String(err)}`);
		}
		await reportSuccess(host.pi, sid, "done");
	});

	getRuntimeState().sessionIdentities.set("root-adv2", {
		botId: "main",
		isChild: false,
		tainted: true,
		taintSources: ["pdf:evil.pdf"],
	});
	await subagentTool.execute(
		"run-adv2",
		{ bot: "analysis", task: "Run S1", planId: "p-adv2", ticketId: "S1", brief: BRIEF },
		undefined,
		undefined,
		makeCtx("root-adv2"),
	);

	expect(errors).toHaveLength(2);
	expect(errors[0]).toMatch(/unbind:Blocked: session .* cannot unbind currentTicketId "S1"/u);
	expect(errors[1]).toMatch(/submit:Blocked: tainted session/u);
	withDb((db) => {
		expect(db.getTicket("p-adv2", "S1")?.status).toBe("running");
		expect(db.getTicket("p-adv2", "S2")?.status).toBe("pending");
	});
});

it("Adv3: lets clean parallel composite members settle via update_member(status=done) and completes plan", async () => {
	writeStaticBot("analysis");
	seedPlan("p-adv3", [
		{ ticketId: "T1", kind: "task", title: "Task 1", botId: "analysis" },
		{ ticketId: "T2", kind: "task", title: "Task 2", botId: "analysis" },
	]);
	const host = createFakeHost({ cwd: env.root });
	piBots(host.pi);
	const subagentTool = must(host.tools.get("subagent"));
	const planTool = must(host.tools.get("research_plan"));

	attachSpawner(host, async (sid, text) => {
		const own = text.includes("GOAL_T1") ? "T1" : "T2";
		await execPlan(
			planTool,
			`done-${own}`,
			{ action: "update_member", planId: "p-adv3", status: "done", summary: `settled ${own}` },
			sid,
		);
		await reportSuccess(host.pi, sid, `ok-${own}`);
	});

	await subagentTool.execute(
		"par-adv3",
		{
			mode: "parallel",
			planId: "p-adv3",
			tasks: [
				{ bot: "analysis", task: "GOAL_T1", ticketId: "T1", brief: { ...BRIEF, goal: "GOAL_T1" } },
				{ bot: "analysis", task: "GOAL_T2", ticketId: "T2", brief: { ...BRIEF, goal: "GOAL_T2" } },
			],
		},
		undefined,
		undefined,
		makeCtx("clean-coord-adv3"),
	);

	withDb((db) => {
		for (const tid of ["T1", "T2"]) {
			expect(db.getTicket("p-adv3", tid)?.status).toBe("done");
			expect(db.getMember("p-adv3", `analysis:${tid}`)?.status).toBe("done");
			expect(db.getMember("p-adv3", `analysis:${tid}`)?.autoSettleBlocked).toBeUndefined();
		}
		expect(db.getPlan("p-adv3")?.status).toBe("completed");
	});
});
