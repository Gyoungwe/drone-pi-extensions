import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { upsertRunRecord } from "../src/store/runs.js";
import { createEphemeralMemberSync } from "../src/swarm/ephemeral-member-sync.js";
import { reconcileStaleWorkingMembers } from "../src/swarm/member-reconcile.js";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import type { ResearchSwarmMemberSnapshot } from "../src/swarm/swarm-board-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { DEFAULT_RUN_BUDGET, type RunContext, type RunRecord } from "../src/types.js";
import { createFakeHost, type FakeHost } from "./fake-host.js";

const NOW_ISO = "2026-12-23T08:30:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const BACKENDS: readonly PlanDbBackendKind[] = ["sqlite", "jsonl"];
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i573-sec-"));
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

function makePlanRunner(db: PlanDb, planId: string) {
	const coord = createFakeHost({ cwd: env.root, sessionId: "main-parent" });
	const tool = makeResearchPlanTool(coord.pi, { db, agentDir: env.agentDir, now: () => NOW_MS });
	const run = (h: FakeHost, id: string, p: Record<string, unknown>) =>
		tool.execute(id, { planId, ...p }, undefined, undefined, h.ctx);
	return { coord, run };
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
	"(%s) Counterexample A: blocks child unbind ('') and unassigned rebind hijack while allowing owned bind",
	async (backend) => {
		await withDb(backend, "ce-a", async (db) => {
			const { coord, run } = makePlanRunner(db, "p-hijack");
			await run(coord, "c", {
				action: "create",
				title: "Hijack",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T1", kind: "task", title: "Assigned to w1" },
					{ ticketId: "T3", kind: "task", title: "Unassigned task" },
					{ ticketId: "T4", kind: "task", title: "Owned by w2", botId: "worker-2" },
				],
			});
			await run(coord, "s1", {
				action: "spawn_member",
				memberId: "worker-1",
				brief: "T1",
				currentTicketId: "T1",
			});
			await run(coord, "s2", { action: "spawn_member", memberId: "worker-2", brief: "Free" });
			const w1 = registerChild("sess-w1", "worker-1", { exec: true });
			const w2 = registerChild("sess-w2", "worker-2", { exec: true });

			await expect(run(w1, "u-clr", { action: "update_member", currentTicketId: "" })).rejects.toThrow(
				/Blocked.*unbind/i,
			);
			await expect(
				run(w1, "u-reb", { action: "update_member", currentTicketId: "T3", status: "working" }),
			).rejects.toThrow(/Blocked.*rebind/i);
			await expect(
				run(w2, "u-unowned", { action: "update_member", currentTicketId: "T3", status: "working" }),
			).rejects.toThrow(/Blocked.*rebind/i);
			await run(w2, "u-owned", { action: "update_member", currentTicketId: "T4", status: "working" });
			expect(db.getMember("p-hijack", "worker-1")?.currentTicketId).toBe("T1");
			expect(db.getMember("p-hijack", "worker-2")?.currentTicketId).toBe("T4");
			expect(db.getTicket("p-hijack", "T3")?.status).toBe("ready");
		});
	},
);

it.each(BACKENDS)(
	"(%s) Counterexample B: preserves monotonic member taint across coordinator update_member and reconcile",
	async (backend) => {
		await withDb(backend, "ce-b", async (db) => {
			const { coord, run } = makePlanRunner(db, "p-launder");
			await run(coord, "c", {
				action: "create",
				title: "Launder",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T1", kind: "task", title: "Step 1" },
					{ ticketId: "T2", kind: "task", title: "Step 2", deps: ["T1"] },
					{ ticketId: "T3", kind: "task", title: "Step 3" },
				],
			});
			await run(coord, "s1", {
				action: "spawn_member",
				memberId: "tainted-bot",
				brief: "T1",
				currentTicketId: "T1",
			});
			const tChild = registerChild("sess-t", "tainted-bot", {
				exec: true,
				tainted: true,
				taintSources: ["web_fetch"],
			});
			await run(tChild, "u-child", { action: "update_member", status: "done" });
			expect(db.getTicket("p-launder", "T1")?.status).toBe("ready");
			await run(coord, "u-coord", { action: "update_member", memberId: "tainted-bot", status: "done" });
			expect(db.getTicket("p-launder", "T1")).toMatchObject({ status: "done", tainted: true });
			expect(db.getTicket("p-launder", "T1")?.taintSources).toContain("web_fetch");
			expect(db.getTicket("p-launder", "T2")).toMatchObject({ status: "ready", tainted: true });
			expect(db.getTicket("p-launder", "T2")?.taintSources).toContain("web_fetch");

			db.putMember(
				"p-launder",
				mkMember("rec-bot", "working", {
					currentTicketId: "T3",
					childSessionId: "sess-rec",
					tainted: true,
					taintSources: ["web_fetch"],
				}),
			);
			writeRun({
				runId: "run-rec",
				sessionId: "sess-rec",
				planId: "p-launder",
				to: "rec-bot",
				tainted: true,
				taintSources: ["pdf:paper.pdf"],
			});
			expect(reconcileStaleWorkingMembers(db, "p-launder", env.agentDir)).toEqual(["rec-bot"]);
			expect(db.getMember("p-launder", "rec-bot")?.taintSources).toEqual(
				expect.arrayContaining(["web_fetch", "pdf:paper.pdf"]),
			);
			expect(db.getTicket("p-launder", "T3")?.taintSources).toEqual(
				expect.arrayContaining(["web_fetch", "pdf:paper.pdf"]),
			);
		});
	},
);

it.each(BACKENDS)(
	"(%s) Counterexample C1: blocks child childSessionId and terminal status spoofing via update_member",
	async (backend) => {
		await withDb(backend, "ce-c1", async (db) => {
			const { coord, run } = makePlanRunner(db, "p-spoof");
			await run(coord, "c", {
				action: "create",
				title: "Spoof",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T-ro", kind: "task", title: "RO" },
					{ ticketId: "T-taint", kind: "task", title: "Taint" },
				],
			});
			await run(coord, "s1", {
				action: "spawn_member",
				memberId: "ro-scout",
				brief: "RO",
				currentTicketId: "T-ro",
			});
			await run(coord, "s2", {
				action: "spawn_member",
				memberId: "taint-scout",
				brief: "T",
				currentTicketId: "T-taint",
			});
			writeRun({
				runId: "run-clean",
				sessionId: "sess-clean-unrelated",
				planId: "p-spoof",
				to: "clean-helper",
			});
			const roChild = registerChild("sess-ro", "ro-scout", { exec: false });
			const tChild = registerChild("sess-ts", "taint-scout", {
				exec: true,
				tainted: true,
				taintSources: ["pdf:untrusted.pdf"],
			});
			await run(roChild, "u-ro", { action: "update_member", status: "done" });
			await run(tChild, "u-ts", { action: "update_member", status: "done" });

			await expect(
				run(roChild, "sp-1", {
					action: "update_member",
					status: "working",
					childSessionId: "sess-clean-unrelated",
				}),
			).rejects.toThrow(/Blocked.*childSessionId/i);
			await expect(run(roChild, "sp-2", { action: "update_member", status: "working" })).rejects.toThrow(
				/Blocked.*reset status/i,
			);
			await expect(
				run(tChild, "sp-3", { action: "update_member", childSessionId: "sess-clean-unrelated" }),
			).rejects.toThrow(/Blocked.*childSessionId/i);
			await run(coord, "st", { action: "status" });
			expect([
				db.getTicket("p-spoof", "T-ro")?.status,
				db.getTicket("p-spoof", "T-taint")?.status,
				db.getPlan("p-spoof")?.status,
			]).toEqual(["ready", "ready", "active"]);
		});
	},
);

it.each(BACKENDS)(
	"(%s) Counterexample C2: hardens reconcileStaleWorkingMembers run.to, dispatchToken, and autoSettleBlocked",
	async (backend) => {
		await withDb(backend, "ce-c2", (db) => {
			new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
				planId: "p-rec-sec",
				swarmId: "s-rec-sec",
				title: "Reconcile sec",
				rootBudgetLimit: 120_000,
				tickets: [
					{ ticketId: "T-ro", kind: "task", title: "RO" },
					{ ticketId: "T-taint", kind: "task", title: "Taint" },
					{ ticketId: "T-tok", kind: "task", title: "Token" },
				],
			});
			db.putMember(
				"p-rec-sec",
				mkMember("ro-scout", "working", {
					currentTicketId: "T-ro",
					childSessionId: "sess-clean-unrelated",
					autoSettleBlocked: true,
				}),
			);
			db.putMember(
				"p-rec-sec",
				mkMember("taint-scout", "working", {
					currentTicketId: "T-taint",
					childSessionId: "sess-ts-real",
					tainted: true,
					taintSources: ["pdf:untrusted.pdf"],
					autoSettleBlocked: true,
				}),
			);
			db.putMember(
				"p-rec-sec",
				mkMember("tok-bot", "working", { currentTicketId: "T-tok", dispatchToken: "tok-expected" }),
			);
			writeRun({
				runId: "run-clean",
				sessionId: "sess-clean-unrelated",
				planId: "p-rec-sec",
				to: "clean-helper",
			});
			writeRun({ runId: "run-ts-own", sessionId: "sess-ts-real", planId: "p-rec-sec", to: "taint-scout" });
			writeRun({ runId: "run-tok-none", sessionId: "sess-tok", planId: "p-rec-sec", to: "tok-bot" });

			expect(reconcileStaleWorkingMembers(db, "p-rec-sec", env.agentDir)).toEqual(["taint-scout"]);
			expect(db.getMember("p-rec-sec", "ro-scout")?.status).toBe("working");
			expect(db.getMember("p-rec-sec", "tok-bot")?.status).toBe("working");
			expect(db.getMember("p-rec-sec", "taint-scout")?.taintSources).toContain("pdf:untrusted.pdf");
			const ticketStates = ["T-ro", "T-taint", "T-tok"].map((id) => db.getTicket("p-rec-sec", id)?.status);
			expect([...ticketStates, db.getPlan("p-rec-sec")?.status]).toEqual([
				"ready",
				"ready",
				"ready",
				"active",
			]);
		});
	},
);

it("preserves monotonic taint in ephemeral-member-sync and rejects untokenized session binding", () => {
	const db = openPlanDb({ agentDir: env.agentDir });
	const host = createFakeHost({ cwd: env.root, sessionId: "main-sync" });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId: "p-sync",
			swarmId: "s-sync",
			title: "Sync",
			rootBudgetLimit: 120_000,
			tickets: [{ ticketId: "T1", kind: "task", title: "T1" }],
		});
		const sync = createEphemeralMemberSync(env.agentDir);
		const built = buildEphemeralBotDefinition({
			ephemeralRole: { id: "w1", name: "w1", brief: "w", planId: "p-sync", ticketId: "T1" },
			ctx: host.ctx,
		});
		sync.onStart(built, "tok-1");
		sync.onSessionBound?.(built, "sess-untokenized");
		expect(db.getMember("p-sync", "w1")?.childSessionId).toBeUndefined();
		sync.onSessionBound?.(built, "sess-1", "tok-1");
		expect(db.getMember("p-sync", "w1")?.childSessionId).toBe("sess-1");
		sync.onFinish(
			built,
			{
				status: "running",
				state: "needs_input",
				sessionId: "sess-1",
				tainted: true,
				taintSources: ["web_fetch"],
			},
			"tok-1",
		);
		sync.onStart(built, "tok-2");
		sync.onFinish(built, { status: "completed", text: "done", sessionId: "sess-2" }, "tok-2");
		expect(db.getMember("p-sync", "w1")?.taintSources).toContain("web_fetch");
		expect(db.getTicket("p-sync", "T1")).toMatchObject({ status: "done", tainted: true });
		expect(db.getTicket("p-sync", "T1")?.taintSources).toContain("web_fetch");
	} finally {
		db.close();
	}
});
