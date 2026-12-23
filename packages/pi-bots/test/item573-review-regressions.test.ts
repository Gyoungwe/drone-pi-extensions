import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { upsertRunRecord } from "../src/store/runs.js";
import { createEphemeralMemberSync } from "../src/swarm/ephemeral-member-sync.js";
import { reconcileStaleWorkingMembers } from "../src/swarm/member-reconcile.js";
import {
	normalizePlanRootBudgetLimit,
	reconcilePlanTerminalStateTx,
	settleEphemeralTicketDoneTx,
} from "../src/swarm/member-ticket-settle.js";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import type { ResearchSwarmMemberSnapshot } from "../src/swarm/swarm-board-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext, type RunRecord } from "../src/types.js";
import { createFakeHost, type FakeHost, must } from "./fake-host.js";

const NOW_ISO = "2026-12-23T08:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const BACKENDS: readonly PlanDbBackendKind[] = ["sqlite", "jsonl"];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i573-rev-"));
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
	opts: { exec: boolean; tainted?: boolean; taintSources?: string[] },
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
		...(opts.tainted ? { tainted: true, taintSources: opts.taintSources ?? ["web_fetch"] } : {}),
	};
	getRuntimeState().runContexts.set(sessionId, runCtx);
	return host;
}

function writeRun(overrides: Partial<RunRecord> & Pick<RunRecord, "runId" | "sessionId" | "planId" | "to">) {
	upsertRunRecord(
		{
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
			tokenUsage: 50,
			startedAt: NOW_ISO,
			finishedAt: NOW_ISO,
			...overrides,
		},
		env.agentDir,
	);
}

it.each(BACKENDS)(
	"(%s) blocks read-only/tainted status mutation and preserves deny across coordinator status",
	async (backend) => {
		await withDb(backend, "status-auth", async (db) => {
			const coord = createFakeHost({ cwd: env.root, sessionId: "main-parent" });
			const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
			const run = (h: FakeHost, id: string, p: Record<string, unknown>) =>
				exec(tool, h, id, { planId: "p-sec", ...p });
			await run(coord, "c", {
				action: "create",
				title: "Sec",
				rootBudgetLimit: 120_000,
				tickets: [{ ticketId: "T1", kind: "task", title: "Clean" }],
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
			const roHost = registerChild("sess-ro", "ro-scout", { exec: false });
			const taintedHost = registerChild("sess-t", "tainted-bot", { exec: true, tainted: true });
			await run(roHost, "u1", { action: "update_member", status: "done" });
			await run(taintedHost, "u2", { action: "update_member", status: "done" });
			await run(roHost, "st-ro", { action: "status" });
			await run(taintedHost, "st-t", { action: "status" });
			await run(coord, "st-coord", { action: "status" });
			expect(db.getTicket("p-sec", "T1")?.status).toBe("ready");
			expect(db.getTicket("p-sec", "T1")?.tainted).toBe(false);
			expect(db.getPlan("p-sec")?.status).toBe("active");
		});
	},
);

it("propagates taint monotonically across syncEphemeralFinish, out-of-order reconcile, and stale runs", () => {
	const db = openPlanDb({ agentDir: env.agentDir });
	const host = createFakeHost({ cwd: env.root, sessionId: "main-taint" });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId: "p-taint",
			swarmId: "s-taint",
			title: "Taint",
			rootBudgetLimit: 120_000,
			tickets: [
				{ ticketId: "T1", kind: "task", title: "S1" },
				{ ticketId: "T2", kind: "task", title: "S2", deps: ["T1"] },
				{ ticketId: "T3", kind: "task", title: "S3", deps: ["T2"] },
			],
		});
		const sync = createEphemeralMemberSync(env.agentDir);
		const mkBot = (id: string, ticketId: string) =>
			buildEphemeralBotDefinition({
				ephemeralRole: { id, name: id, brief: "w", planId: "p-taint", ticketId },
				ctx: host.ctx,
			});
		const b2 = mkBot("w2", "T2");
		sync.onStart(b2, "tok-2");
		sync.onFinish(
			b2,
			{
				status: "completed",
				text: "T2 done",
				sessionId: "sess-2",
				tainted: true,
				taintSources: ["web_fetch"],
			},
			"tok-2",
		);
		const b1 = mkBot("w1", "T1");
		sync.onStart(b1, "tok-1");
		sync.onSessionBound?.(b1, "sess-1", "tok-1");
		sync.onFinish(b1, { status: "failed", text: "stale untokenized" });
		expect(db.getMember("p-taint", "w1")?.status).toBe("working");
		sync.onFinish(b1, { status: "completed", text: "T1 clean" }, "tok-1");
		expect(db.getMember("p-taint", "w1")?.childSessionId).toBe("sess-1");
		db.putMember("p-taint", mkMember("w3", "working", { currentTicketId: "T3", childSessionId: "sess-3" }));
		writeRun({
			runId: "run-w3",
			sessionId: "sess-3",
			planId: "p-taint",
			to: "w3",
			summary: "T3 from pdf",
			tainted: true,
			taintSources: ["pdf:paper.pdf"],
		});
		expect(reconcileStaleWorkingMembers(db, "p-taint", env.agentDir)).toEqual(["w3"]);
		expect(db.getTicket("p-taint", "T1")?.tainted).toBe(false);
		expect(db.getTicket("p-taint", "T2")?.taintSources).toContain("web_fetch");
		expect(db.getTicket("p-taint", "T3")?.taintSources).toEqual(
			expect.arrayContaining(["web_fetch", "pdf:paper.pdf"]),
		);
	} finally {
		db.close();
	}
});

it.each(BACKENDS)(
	"(%s) blocks child rebind hijack, releases held tickets on failed/stopped update_member, and converges claimed done",
	async (backend) => {
		await withDb(backend, "hijack-release", async (db) => {
			const coord = createFakeHost({ cwd: env.root, sessionId: "main-parent" });
			const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
			const run = (h: FakeHost, id: string, p: Record<string, unknown>) =>
				exec(tool, h, id, { planId: "p-hr", ...p });
			await run(coord, "c", {
				action: "create",
				title: "HR",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T1", kind: "task", title: "One" },
					{ ticketId: "T2", kind: "task", title: "Two", botId: "worker-2" },
					{ ticketId: "T3", kind: "task", title: "Three" },
				],
			});
			await run(coord, "s1", {
				action: "spawn_member",
				memberId: "worker-1",
				brief: "T1",
				currentTicketId: "T1",
			});
			await run(coord, "s2", {
				action: "spawn_member",
				memberId: "worker-2",
				brief: "T2",
				currentTicketId: "T2",
			});
			const w1Host = registerChild("sess-w1", "worker-1", { exec: true });
			await expect(
				run(w1Host, "hijack", { action: "update_member", currentTicketId: "T2", status: "done" }),
			).rejects.toThrow(/Blocked/);
			await run(coord, "cl1", { action: "claim", ticketId: "T1", claimerId: "worker-1", attemptId: "a1" });
			await run(coord, "stop1", { action: "update_member", memberId: "worker-1", status: "stopped" });
			expect(db.getTicket("p-hr", "T1")?.status).toBe("ready");
			await run(coord, "cl1b", { action: "claim", ticketId: "T1", claimerId: "worker-1", attemptId: "a2" });
			await run(coord, "fail1", {
				action: "update_member",
				memberId: "worker-1",
				status: "failed",
				summary: "OOM crash",
			});
			expect(db.getTicket("p-hr", "T1")?.status).toBe("failed");
			await run(coord, "cl2", { action: "claim", ticketId: "T2", claimerId: "worker-2", attemptId: "a3" });
			db.putMember("p-hr", mkMember("worker-2", "done", { currentTicketId: "T2" }));
			db.upsertTicket({
				...must(db.getTicket("p-hr", "T1")),
				ticketId: "T1:q1",
				kind: "question",
				status: "ready",
				parentTicketId: "T1",
			});
			const rec = db.transaction((tx) => reconcilePlanTerminalStateTx(tx, "p-hr", NOW_ISO));
			expect(rec.settledTicketIds).toEqual(["T2"]);
			expect(rec.unboundRemainingTicketIds).toEqual(["T3"]);
		});
	},
);

it("rejects mismatched botId, artifact-less done deps, and isolated failNote leaks on reconcile", async () => {
	await withDb("sqlite", "edge-guards", (db) => {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId: "p-edge",
			swarmId: "s-edge",
			title: "Edge",
			rootBudgetLimit: 120_000,
			tickets: [
				{ ticketId: "T1", kind: "task", title: "Dep", botId: "owner-a" },
				{ ticketId: "T2", kind: "task", title: "Child", deps: ["T1"] },
				{ ticketId: "T-iso", kind: "task", title: "Iso", blindVisibility: "isolated" },
			],
		});
		expect(
			db.transaction((tx) =>
				settleEphemeralTicketDoneTx(tx, {
					planId: "p-edge",
					memberId: "intruder",
					ticketId: "T1",
					now: NOW_ISO,
				}),
			).settledTicketIds,
		).toEqual([]);
		db.upsertTicket({ ...must(db.getTicket("p-edge", "T1")), status: "done", artifactDigests: [] });
		expect(
			db.transaction((tx) =>
				settleEphemeralTicketDoneTx(tx, { planId: "p-edge", memberId: "w2", ticketId: "T2", now: NOW_ISO }),
			).settledTicketIds,
		).toEqual([]);
		db.upsertTicket({ ...must(db.getTicket("p-edge", "T-iso")), status: "claimed" });
		db.putMember(
			"p-edge",
			mkMember("iso-w", "working", { currentTicketId: "T-iso", childSessionId: "s-iso" }),
		);
		writeRun({
			runId: "run-iso",
			sessionId: "s-iso",
			planId: "p-edge",
			to: "iso-w",
			status: "failed",
			outcome: "failed",
			summary: "SECRET_ISOLATED_FAILURE",
		});
		expect(reconcileStaleWorkingMembers(db, "p-edge", env.agentDir)).toEqual(["iso-w"]);
		expect(db.getTicket("p-edge", "T-iso")?.summary ?? "").not.toContain("SECRET_ISOLATED_FAILURE");
	});
});

it("enforces rootBudgetLimit and reserveBudget boundary validation and safe fallback targets", async () => {
	expect(Object.is(normalizePlanRootBudgetLimit(-0, 120_000).limit, 0)).toBe(true);
	expect(normalizePlanRootBudgetLimit(0.5, 120_000)).toMatchObject({ limit: 120_000, adjustedFrom: 0.5 });
	expect(normalizePlanRootBudgetLimit(999, 120_000)).toMatchObject({ limit: 120_000, adjustedFrom: 999 });
	expect(normalizePlanRootBudgetLimit(1000, 120_000)).toEqual({ limit: 1000, note: "" });
	expect(normalizePlanRootBudgetLimit(100, 0).limit).toBe(DEFAULT_RUN_BUDGET.maxTokens);
	expect(normalizePlanRootBudgetLimit(100, 500).limit).toBe(DEFAULT_RUN_BUDGET.maxTokens);
	expect(normalizePlanRootBudgetLimit(undefined, 0).limit).toBe(0);
	await withDb("sqlite", "budget-edge", async (db) => {
		const coord = createFakeHost({ cwd: env.root, sessionId: "main-bud" });
		const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
		await exec(tool, coord, "ok", {
			action: "create",
			planId: "p-ok",
			title: "Ok",
			rootBudgetLimit: 0,
			tickets: [{ ticketId: "T1", kind: "task", title: "T1" }],
		});
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "100", null]) {
			await expect(
				exec(tool, coord, "bad-b", {
					action: "create",
					planId: "p-bad-b",
					title: "Bad",
					rootBudgetLimit: bad,
					tickets: [{ ticketId: "T1", kind: "task", title: "T1" }],
				}),
			).rejects.toThrow(/rootBudgetLimit must be a finite non-negative number/);
		}
		for (const badReserve of [-5, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
			await expect(
				exec(tool, coord, "bad-r", {
					action: "claim",
					planId: "p-ok",
					ticketId: "T1",
					claimerId: "owner-a",
					attemptId: "att-bad",
					reserveBudget: badReserve,
				}),
			).rejects.toThrow(/reserveBudget must be a finite non-negative number/);
		}
	});
});
