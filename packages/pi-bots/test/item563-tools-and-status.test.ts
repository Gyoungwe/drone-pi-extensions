import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSwarmCoordinatorPrompt } from "../src/commands/swarm-prompt.js";
import { BOT_EVENTS } from "../src/events.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { listRunRecords, upsertRunRecord } from "../src/store/runs.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createEphemeralMemberSync } from "../src/swarm/swarm-board-db.js";
import { authorizeClaimInput, resolveResearchPlanCallerAccess } from "../src/swarm/tool-auth.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext } from "../src/types.js";
import { createFakeHost } from "./fake-host.js";

const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i563-tools-"));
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

function createActivePlan(planId: string, projectDir: string, rootBudgetLimit = 2_000_000) {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const scheduler = new ResearchPlanScheduler({ db, projectDir });
		scheduler.createPlan({
			planId,
			swarmId: `swarm-${planId}`,
			title: `Plan ${planId}`,
			projectDir,
			rootBudgetLimit,
			tickets: [{ ticketId: "t1", kind: "task", title: "Task 1" }],
		});
	} finally {
		db.close();
	}
}

describe("Item #563 Bug 1: bot_report injected into ephemeral base tools", () => {
	it("includes bot_report in buildMinimalTools even when exec and egress are both false", () => {
		const host = createFakeHost({ cwd: env.root, sessionId: "main-b1" });
		const built = buildEphemeralBotDefinition({
			ephemeralRole: {
				id: "source-scribe",
				name: "Source Scribe",
				brief: "Read sources only.",
				capabilities: { exec: false, egress: false },
			},
			ctx: host.ctx,
		});
		expect(built.bot.tools).toContain("bot_report");
		expect(built.bot.tools).toEqual(["read", "grep", "find", "ls", "research_plan", "bot_report"]);
	});
});

function makeChildCtx(sessionId: string, botId: string, exec: boolean, egress: boolean) {
	const host = createFakeHost({ cwd: env.root, sessionId });
	const built = buildEphemeralBotDefinition({
		ephemeralRole: { id: botId, name: botId, brief: "work", capabilities: { exec, egress } },
		ctx: createFakeHost({ cwd: env.root, sessionId: "main-parent" }).ctx,
	});
	const runCtx: RunContext = {
		runId: `run-${botId}`,
		dispatchId: `disp-${botId}`,
		rootRunId: "root-ro",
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
	};
	getRuntimeState().runContexts.set(sessionId, runCtx);
	return host.ctx;
}

function readMemberStatus(planId: string, memberId: string): string | undefined {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return db.getMember(planId, memberId)?.status;
	} finally {
		db.close();
	}
}

describe("Item #563 Bug 3: isReadOnly decoupled from egress", () => {
	it("treats { exec: true, egress: false } as writable for task claims and { exec: false, egress: true } as read-only", () => {
		createActivePlan("plan-ro", env.root);
		const db = openPlanDb({ agentDir: env.agentDir });
		try {
			const daAccess = resolveResearchPlanCallerAccess(
				makeChildCtx("sess-da", "data-architect", true, false),
			);
			expect(daAccess.isReadOnly).toBe(false);
			expect(authorizeClaimInput(daAccess, db, "plan-ro", "t1", {})).toEqual({
				claimerId: "data-architect",
				attemptId: "run-data-architect",
			});

			const netAccess = resolveResearchPlanCallerAccess(makeChildCtx("sess-net", "net-scout", false, true));
			expect(netAccess.isReadOnly).toBe(true);
			expect(() => authorizeClaimInput(netAccess, db, "plan-ro", "t1", {})).toThrow(/read-only bot/i);
		} finally {
			db.close();
		}
	});

	it("reminds coordinator in /swarm prompt that writable ephemeralRole needs capabilities: { exec: true }", () => {
		const prompt = buildSwarmCoordinatorPrompt({ goal: "Analyze data", bots: [] });
		expect(prompt).toContain("capabilities: { exec: true }");
	});
});

it("Item #563 Bug 4: updates swarm_members from working to failed/done via settled callback in async mode", async () => {
	createActivePlan("plan-async", env.root);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-async" });
	let releaseChild: () => void = () => undefined;
	const childGate = new Promise<void>((resolve) => {
		releaseChild = resolve;
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					await childGate;
					throw new Error("BudgetExceeded in background");
				},
				getLastAssistantText: () => "running",
			},
		});
	});
	const subagent = makeSubagentTool(host.pi, {
		ephemeralMemberSync: createEphemeralMemberSync(env.agentDir),
	});
	const started = await subagent.execute(
		"a1",
		{
			ephemeralRole: { id: "async-bot", name: "Async Bot", brief: "work", planId: "plan-async" },
			task: "Long task",
			waitMode: "async",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect((started.details as { status: string }).status).toBe("running");
	expect(readMemberStatus("plan-async", "async-bot")).toBe("working");
	releaseChild();
	await vi.waitFor(() => expect(readMemberStatus("plan-async", "async-bot")).toBe("failed"));
});

it("Item #563 Bug 4: reconciles stale working members during research_plan(action='status')", async () => {
	createActivePlan("plan-rec", env.root);
	const nowIso = new Date().toISOString();
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		db.putMember("plan-rec", {
			memberId: "stale-bot",
			displayName: "Stale Bot",
			roleSummary: "r",
			brief: "b",
			ephemeral: true,
			status: "working",
			capabilities: { exec: true, egress: false },
			childSessionId: "sess-stale-1",
			spawnedAt: nowIso,
			updatedAt: nowIso,
		});
	} finally {
		db.close();
	}
	upsertRunRecord(
		{
			v: 1,
			runId: "run-stale-1",
			rootRunId: "root-stale",
			sessionId: "sess-stale-1",
			from: "main",
			to: "stale-bot",
			depth: 1,
			round: 1,
			status: "completed",
			state: "finished",
			outcome: "succeeded",
			revision: 2,
			cwd: env.root,
			task: "done task",
			tokenUsage: 500,
			startedAt: nowIso,
			finishedAt: nowIso,
		},
		env.agentDir,
	);
	expect(listRunRecords(undefined, env.agentDir)).toHaveLength(1);
	const host = createFakeHost({ cwd: env.root, sessionId: "main-rec" });
	const planTool = makeResearchPlanTool(host.pi, { agentDir: env.agentDir });
	await planTool.execute("st", { action: "status", planId: "plan-rec" }, undefined, undefined, host.ctx);
	expect(readMemberStatus("plan-rec", "stale-bot")).toBe("done");
});
