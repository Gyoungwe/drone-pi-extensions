import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord, upsertRunRecord } from "../src/store/runs.js";
import { syncPlanBudgetUsed } from "../src/swarm/budget-sync.js";
import { reserveBudget, settleBudget } from "../src/swarm/claims.js";
import { reconcileStaleWorkingMembers } from "../src/swarm/member-reconcile.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createEphemeralMemberSync } from "../src/swarm/swarm-board-db.js";
import { authorizeClaimInput, resolveResearchPlanCallerAccess } from "../src/swarm/tool-auth.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import type { BuiltEphemeralBot } from "../src/tools/subagent-ephemeral.js";
import { type BotDefinition, DEFAULT_RUN_BUDGET, type RunContext, type RunRecord } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	env.root = mkdtempSync(join(tmpdir(), "i563-sec-"));
	env.agentDir = join(env.root, "agent");
	mkdirSync(join(env.agentDir, "agents"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", env.agentDir);
});

afterEach(() => {
	resetRuntimeStateForTests();
	vi.unstubAllEnvs();
	rmSync(env.root, { recursive: true, force: true });
});

function seedPlan(planId: string, rootBudgetLimit = 100) {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root }).createPlan({
			planId,
			swarmId: `swarm-${planId}`,
			title: `Plan ${planId}`,
			projectDir: env.root,
			rootBudgetLimit,
			tickets: [{ ticketId: "t1", kind: "task", title: "Task 1" }],
		});
	} finally {
		db.close();
	}
}

function readPlanUsed(planId: string): number | undefined {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		return db.getPlan(planId)?.rootBudgetUsed;
	} finally {
		db.close();
	}
}

function makeBuilt(planId: string, id = "worker"): BuiltEphemeralBot {
	const bot: BotDefinition = {
		id,
		idDerived: true,
		name: id,
		description: id,
		tools: ["read", "research_plan", "bot_report"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		capabilities: { exec: true, egress: false },
		schedule: [],
		enabled: true,
		prompt: "work",
		sourceKind: "ephemeral",
		sourcePath: `ephemeral://${id}`,
		sha256: "a".repeat(64),
		bundled: false,
		bundledVerified: false,
	};
	return {
		bot,
		roleSummary: id,
		brief: "work",
		capabilities: { exec: true, egress: false },
		planId,
		ticketId: "t1",
	};
}

function makeRun(overrides: Partial<RunRecord> & Pick<RunRecord, "runId" | "sessionId" | "to">): RunRecord {
	const nowIso = new Date().toISOString();
	return {
		v: 1,
		rootRunId: "root-r",
		from: "main",
		depth: 1,
		round: 1,
		status: "completed",
		state: "finished",
		outcome: "succeeded",
		revision: 2,
		cwd: env.root,
		task: "task",
		tokenUsage: 10,
		startedAt: nowIso,
		finishedAt: nowIso,
		...overrides,
	};
}

it("Item #563 sec-1: tracks per-root budget deltas without overwriting other roots or reservations", () => {
	seedPlan("plan-multi-root", 100);
	const cA = {
		totalRuns: 1,
		activeByParent: new Map(),
		pairRounds: new Map(),
		totalTokens: 80,
		rootRunId: "root-a",
	};
	const cB = {
		totalRuns: 1,
		activeByParent: new Map(),
		pairRounds: new Map(),
		totalTokens: 10,
		rootRunId: "root-b",
	};
	syncPlanBudgetUsed({
		agentDir: env.agentDir,
		cwd: env.root,
		planId: "plan-multi-root",
		rootRunId: "root-a",
		usedTokens: 80,
		counters: cA,
	});
	expect(readPlanUsed("plan-multi-root")).toBe(80);
	syncPlanBudgetUsed({
		agentDir: env.agentDir,
		cwd: env.root,
		planId: "plan-multi-root",
		rootRunId: "root-b",
		usedTokens: 10,
		counters: cB,
	});
	expect(readPlanUsed("plan-multi-root")).toBe(90);

	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(reserveBudget(db, "plan-multi-root", 10).ok).toBe(true);
		expect(reserveBudget(db, "plan-multi-root", 1).ok).toBe(false);
		expect(db.getPlan("plan-multi-root")?.rootBudgetReserved).toBe(10);
	} finally {
		db.close();
	}
	expect(readPlanUsed("plan-multi-root")).toBe(90);
	syncPlanBudgetUsed({
		agentDir: env.agentDir,
		cwd: env.root,
		planId: "plan-multi-root",
		rootRunId: "root-a",
		usedTokens: 85,
		counters: cA,
	});
	expect(readPlanUsed("plan-multi-root")).toBe(95);
	syncPlanBudgetUsed({
		agentDir: env.agentDir,
		cwd: env.root,
		planId: "plan-multi-root",
		rootRunId: "root-a",
		usedTokens: 0,
		reset: true,
		counters: cA,
	});
	expect(readPlanUsed("plan-multi-root")).toBe(10);
});

it("Item #563 sec-2: rejects stale round finish even before round B binds childSessionId", () => {
	seedPlan("plan-tok");
	const db0 = openPlanDb({ agentDir: env.agentDir });
	try {
		db0.transaction((tx) => {
			const t1 = tx.getTicket("plan-tok", "t1");
			if (t1) tx.putTicket({ ...t1, status: "claimed", claimedBy: "worker", attemptId: "att-b" });
		});
	} finally {
		db0.close();
	}
	const sync = createEphemeralMemberSync(env.agentDir);
	const built = makeBuilt("plan-tok", "worker");
	sync.onStart(built, "tok-a");
	sync.onSessionBound?.(built, "sess-a", "tok-a");
	sync.onStart(built, "tok-b");
	// Round A completes or fails BEFORE round B binds its sessionId.
	sync.onFinish(
		built,
		{ status: "failed", state: "finished", sessionId: "sess-a", text: "stale A" },
		"tok-a",
	);
	const dbMid = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(dbMid.getMember("plan-tok", "worker")?.status).toBe("working");
		expect(dbMid.getMember("plan-tok", "worker")?.dispatchToken).toBe("tok-b");
		expect(dbMid.getTicket("plan-tok", "t1")?.status).toBe("running");
	} finally {
		dbMid.close();
	}
	sync.onSessionBound?.(built, "sess-a", "tok-a");
	sync.onSessionBound?.(built, "sess-b", "tok-b");
	sync.onFinish(built, { status: "failed", state: "finished", sessionId: "sess-b", text: "real B" }, "tok-b");
	const dbEnd = openPlanDb({ agentDir: env.agentDir });
	try {
		const member = dbEnd.getMember("plan-tok", "worker");
		expect(member?.status).toBe("failed");
		expect(member?.childSessionId).toBe("sess-b");
		expect(dbEnd.getTicket("plan-tok", "t1")?.summary).toContain("real B");
	} finally {
		dbEnd.close();
	}
});

it("Item #563 sec-3: reconcileStaleWorkingMembers does not match terminal run 500ms before updatedAt", () => {
	seedPlan("plan-floor");
	const tMs = Date.parse("2026-12-22T00:00:01.000Z");
	const updatedIso = new Date(tMs).toISOString();
	const olderIso = new Date(tMs - 500).toISOString();
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		db.putMember("plan-floor", {
			memberId: "floor-bot",
			displayName: "Floor",
			roleSummary: "r",
			brief: "b",
			ephemeral: true,
			status: "working",
			capabilities: { exec: true, egress: false },
			spawnedAt: updatedIso,
			updatedAt: updatedIso,
		});
		upsertRunRecord(
			makeRun({
				runId: "old-500ms",
				sessionId: "sess-old",
				planId: "plan-floor",
				to: "floor-bot",
				status: "failed",
				outcome: "failed",
				startedAt: olderIso,
				finishedAt: olderIso,
			}),
			env.agentDir,
		);
		expect(reconcileStaleWorkingMembers(db, "plan-floor", env.agentDir)).toEqual([]);
		expect(db.getMember("plan-floor", "floor-bot")?.status).toBe("working");
	} finally {
		db.close();
	}
});

it("Item #563 sec-4: child resolveResearchPlanCallerAccess requires strict boolean exec === true", () => {
	seedPlan("plan-auth");
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const checkExec = (sessionId: string, capabilities: unknown) => {
			const host = createFakeHost({ cwd: env.root, sessionId });
			const bot = {
				...makeBuilt("plan-auth", "child-auth").bot,
				capabilities: capabilities as BotDefinition["capabilities"],
			};
			const runCtx: RunContext = {
				runId: `run-${sessionId}`,
				dispatchId: `disp-${sessionId}`,
				rootRunId: "root-auth",
				sessionId,
				parentSessionId: "main-parent",
				botId: "child-auth",
				bot,
				callChain: ["main", "child-auth"],
				depth: 1,
				round: 1,
				effectivePermission: "ask",
				parentHasUser: false,
				cwd: env.root,
				budget: DEFAULT_RUN_BUDGET,
			};
			getRuntimeState().runContexts.set(sessionId, runCtx);
			const access = resolveResearchPlanCallerAccess(host.ctx);
			expect(access.isReadOnly).toBe(true);
			expect(() => authorizeClaimInput(access, db, "plan-auth", "t1", {})).toThrow(/read-only bot/i);
		};
		checkExec("sess-missing-exec", { egress: true });
		checkExec("sess-string-exec", { exec: "false", egress: true });
		checkExec("sess-missing-caps", undefined);
	} finally {
		db.close();
	}
});

it("Item #563 sec-5: DRONE_SWARM_MAX_TOKENS=0 plan allows positive reserveBudget and settlement", async () => {
	vi.stubEnv("DRONE_SWARM_MAX_TOKENS", "0");
	const host = createFakeHost({ cwd: env.root, sessionId: "main-unlim-plan" });
	const planTool = makeResearchPlanTool(host.pi, { agentDir: env.agentDir });
	await planTool.execute(
		"create-u",
		{
			action: "create",
			planId: "plan-unlim",
			title: "Unlimited",
			tickets: [{ ticketId: "t1", kind: "task", title: "T1" }],
		},
		undefined,
		undefined,
		host.ctx,
	);
	await planTool.execute(
		"claim-u",
		{
			action: "claim",
			planId: "plan-unlim",
			ticketId: "t1",
			claimerId: "worker",
			attemptId: "a1",
			reserveBudget: 500,
		},
		undefined,
		undefined,
		host.ctx,
	);
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(db.getPlan("plan-unlim")).toMatchObject({
			rootBudgetLimit: 0,
			rootBudgetUsed: 0,
			rootBudgetReserved: 500,
		});
		const settled = settleBudget(db, "plan-unlim", 500, 1200);
		expect(settled).toMatchObject({ ok: true, exceeded: false });
		expect(settled.plan).toMatchObject({ rootBudgetUsed: 1200, rootBudgetReserved: 0 });
	} finally {
		db.close();
	}
});

it("Item #563 sec-6: rejects Infinity/NaN raw tokenUsage in mergeObservation so JSON stays finite", () => {
	const base = makeRun({
		runId: "run-inf",
		sessionId: "sess-inf",
		to: "w",
		state: "running",
		status: "running",
		tokenUsage: 3,
		revision: 1,
	});
	upsertRunRecord(base, env.agentDir);
	upsertRunRecord({ ...base, tokenUsage: Number.POSITIVE_INFINITY }, env.agentDir);
	upsertRunRecord({ ...base, tokenUsage: Number.NaN }, env.agentDir);
	const persisted = must(readRunRecord("run-inf", env.agentDir), "run-inf");
	expect(persisted.tokenUsage).toBe(3);
	expect(JSON.stringify(persisted)).not.toContain('"tokenUsage":null');
});

it("Item #563 sec-1 (JSONL): preserves budgetShares across JSONL transactions and resets only target root", () => {
	const jsonlDir = mkdtempSync(join(tmpdir(), "i563-jsonl-"));
	try {
		const db = openPlanDb({ dataDir: jsonlDir, backend: "jsonl" });
		try {
			new ResearchPlanScheduler({ db }).createPlan({
				planId: "plan-jsonl",
				swarmId: "swarm-jsonl",
				title: "JSONL shares",
				rootBudgetLimit: 100,
				tickets: [{ ticketId: "t1", kind: "task", title: "T1" }],
			});
			const applyShare = (rootRunId: string, used: number, reset = false) =>
				db.transaction((tx) => {
					const p = must(tx.getPlan("plan-jsonl"), "plan-jsonl");
					const prev = tx.getRootBudgetShare(p.planId, rootRunId);
					const nextUsed = reset
						? Math.max(0, p.rootBudgetUsed - prev)
						: p.rootBudgetUsed + Math.max(0, used - prev);
					tx.setRootBudgetShare(p.planId, rootRunId, reset ? 0 : Math.max(prev, used));
					tx.putPlan({ ...p, rootBudgetUsed: nextUsed, updatedAt: new Date().toISOString() });
				});
			applyShare("root-a", 80);
			applyShare("root-b", 10);
			expect(reserveBudget(db, "plan-jsonl", 10).ok).toBe(true);
			applyShare("root-a", 85);
			applyShare("root-a", 85);
			expect(db.getPlan("plan-jsonl")).toMatchObject({ rootBudgetUsed: 95, rootBudgetReserved: 10 });
			applyShare("root-a", 0, true);
			expect(db.getPlan("plan-jsonl")).toMatchObject({ rootBudgetUsed: 10, rootBudgetReserved: 10 });
		} finally {
			db.close();
		}
	} finally {
		rmSync(jsonlDir, { recursive: true, force: true });
	}
});
