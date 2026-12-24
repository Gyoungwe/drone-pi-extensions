import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	hasPlanStoreFiles,
	listPlanBoardProjections,
	readGroupedPlansOverview,
	readIsolatedBlindSessions,
	readPlanBoardProjection,
} from "../src/store.js";
import { openPlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import type { ResearchSwarmMemberSnapshot } from "../src/swarm/swarm-board-schema.js";
import { computePlanHash, type ResearchPlan, type ResearchTicket } from "../src/swarm/ticket-schema.js";

const tempDirs: string[] = [];
const NOW = "2026-12-24T01:00:00.000Z";

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const makeTicket = (
	overrides: Partial<ResearchTicket> & { ticketId: string; planId: string },
): ResearchTicket => ({
	kind: "task",
	status: "ready",
	title: `Ticket ${overrides.ticketId}`,
	deps: [],
	artifactDigests: [],
	reworkRound: 0,
	maxReworkRounds: 2,
	blindVisibility: "revealed",
	tainted: false,
	taintSources: [],
	createdAt: NOW,
	updatedAt: NOW,
	...overrides,
});

const makePlan = (
	overrides: Partial<ResearchPlan> & { planId: string },
	tickets: readonly ResearchTicket[],
): ResearchPlan => ({
	swarmId: `swarm-${overrides.planId}`,
	title: `Plan ${overrides.planId}`,
	planHash: computePlanHash(tickets),
	status: "active",
	rootBudgetLimit: 100_000,
	rootBudgetUsed: 12_000,
	createdAt: NOW,
	updatedAt: NOW,
	...overrides,
});

const makeMember = (
	overrides: Partial<ResearchSwarmMemberSnapshot> & { memberId: string },
): ResearchSwarmMemberSnapshot => ({
	displayName: overrides.memberId,
	roleSummary: "worker",
	brief: "work",
	ephemeral: true,
	status: "working",
	capabilities: { exec: false, egress: false },
	spawnedAt: NOW,
	updatedAt: NOW,
	...overrides,
});

function seedGroupedPlans(agentDir: string, backend: PlanDbBackendKind, projA: string, projB: string): void {
	const db = openPlanDb({ agentDir, backend });
	try {
		const [t1, t2, t3] = [
			makeTicket({ ticketId: "T1", planId: "p-a1" }),
			makeTicket({ ticketId: "T2", planId: "p-a2" }),
			makeTicket({ ticketId: "T3", planId: "p-b1" }),
		];
		db.createPlan(makePlan({ planId: "p-a1", projectDir: projA, updatedAt: NOW }, [t1]), [t1]);
		db.createPlan(
			makePlan(
				{ planId: "p-a2", projectDir: `${projA}/`, status: "paused", updatedAt: "2026-12-24T03:00:00.000Z" },
				[t2],
			),
			[t2],
		);
		db.createPlan(
			makePlan(
				{ planId: "p-b1", projectDir: projB, status: "completed", updatedAt: "2026-12-24T02:00:00.000Z" },
				[t3],
			),
			[t3],
		);
		db.putMember("p-a2", makeMember({ memberId: "worker-1", capabilities: { exec: true, egress: false } }));
	} finally {
		db.close();
	}
}

function buildBlindFixtures() {
	const tickets = [
		makeTicket({ ticketId: "T-open", planId: "p-blind", botId: "builder" }),
		makeTicket({
			ticketId: "T-blind-1",
			planId: "p-blind",
			kind: "blind_review",
			status: "running",
			botId: "critic",
			blindVisibility: "isolated",
			summary: "secret draft findings",
			artifactDigests: [{ path: "secret.md", sha256: "a".repeat(64) }],
		}),
		makeTicket({
			ticketId: "T-blind-2",
			planId: "p-blind",
			kind: "blind_review",
			status: "running",
			botId: "auditor:T-blind-2",
			blindVisibility: "isolated",
		}),
		makeTicket({
			ticketId: "T-blind-done",
			planId: "p-blind",
			kind: "blind_review",
			status: "done",
			botId: "done-critic",
			blindVisibility: "isolated",
		}),
	];
	const members = [
		makeMember({
			memberId: "builder-1",
			presetBotId: "builder",
			currentTicketId: "T-open",
			childSessionId: "sess-open",
		}),
		makeMember({ memberId: "critic-ephemeral", presetBotId: "critic", childSessionId: "sess-blind-preset" }),
		makeMember({
			memberId: "auditor-ephemeral",
			presetBotId: "auditor",
			currentTicketId: "T-blind-2",
			childSessionId: "sess-blind-compound",
		}),
		makeMember({
			memberId: "done-critic",
			status: "done",
			currentTicketId: "T-blind-done",
			childSessionId: "sess-blind-done",
		}),
	];
	return { tickets, members };
}

function seedBlindPlan(agentDir: string, backend: PlanDbBackendKind, proj: string): void {
	const db = openPlanDb({ agentDir, backend });
	try {
		const { tickets, members } = buildBlindFixtures();
		db.createPlan(makePlan({ planId: "p-blind", projectDir: proj }, tickets), tickets);
		for (const member of members) db.putMember("p-blind", member);
		db.appendBoardPost("p-blind", {
			planId: "p-blind",
			authorId: "builder-1",
			targetIds: [],
			kind: "progress",
			ticketId: "T-open",
			text: "public update",
			createdAt: "2026-12-24T01:05:00.000Z",
		});
		db.appendBoardPost("p-blind", {
			planId: "p-blind",
			authorId: "critic-ephemeral",
			targetIds: [],
			kind: "review",
			ticketId: "T-blind-1",
			text: "secret blind review note",
			isolated: true,
			createdAt: "2026-12-24T01:06:00.000Z",
		});
	} finally {
		db.close();
	}
}

describe("@gyoungwe/pi-bots/store read-only projections: empty dirs", () => {
	it("returns empty results on missing/empty dirs without creating files on disk", () => {
		const root = makeTempDir("pi-bots-empty-");
		const missingAgentDir = join(root, "does-not-exist");

		expect(hasPlanStoreFiles(missingAgentDir)).toBe(false);
		expect(readGroupedPlansOverview(missingAgentDir)).toEqual({ ok: true, groups: [] });
		expect(listPlanBoardProjections(missingAgentDir)).toEqual({ ok: true, plans: [] });
		expect(readPlanBoardProjection(missingAgentDir, "plan-1")).toEqual({ ok: true, plan: null });
		expect(readIsolatedBlindSessions(missingAgentDir).sessionIds.size).toBe(0);
		expect(existsSync(missingAgentDir)).toBe(false);

		const emptyAgentDir = join(root, "empty-agent");
		mkdirSync(emptyAgentDir, { recursive: true });
		expect(readGroupedPlansOverview(emptyAgentDir)).toEqual({ ok: true, groups: [] });
		expect(existsSync(join(emptyAgentDir, "pi-bots"))).toBe(false);
	});
});

describe.each<PlanDbBackendKind>(["sqlite", "jsonl"])(
	"@gyoungwe/pi-bots/store dual backend (%s)",
	(backend) => {
		it("groups plans by canonicalized projectDir and enforces cross-project isolation", () => {
			const agentDir = makeTempDir(`pi-bots-group-${backend}-`);
			const projA = makeTempDir("proj-a-");
			const projB = makeTempDir("proj-b-");
			seedGroupedPlans(agentDir, backend, projA, projB);

			const all = readGroupedPlansOverview(agentDir);
			expect(all.ok).toBe(true);
			expect(all.groups).toHaveLength(2);
			expect(all.groups[0]?.plans.map((p) => p.planId)).toEqual(["p-a2", "p-a1"]);
			expect(all.groups[0]?.plans[0]).toMatchObject({
				status: "blocked",
				memberCount: 1,
				storageBackend: backend,
			});

			const onlyB = readGroupedPlansOverview(agentDir, { projectDir: projB });
			expect(onlyB.groups).toHaveLength(1);
			expect(onlyB.groups[0]?.plans.map((p) => p.planId)).toEqual(["p-b1"]);
			expect(readPlanBoardProjection(agentDir, "p-a1", { expectedProjectDir: projB })).toEqual({
				ok: true,
				plan: null,
				projectMismatch: true,
			});
			expect(readPlanBoardProjection(agentDir, "p-a1", { expectedProjectDir: projA }).plan?.planId).toBe(
				"p-a1",
			);
		});

		it("redacts unrevealed blind reviews and isolates compound bot:ticket & presetBotId sessions", () => {
			const agentDir = makeTempDir(`pi-bots-blind-${backend}-`);
			const proj = makeTempDir("proj-blind-");
			seedBlindPlan(agentDir, backend, proj);

			const plan = readPlanBoardProjection(agentDir, "p-blind").plan;
			expect(plan?.tickets.find((t) => t.ticketId === "T-blind-1")?.summary).toBeUndefined();
			expect(plan?.tickets.find((t) => t.ticketId === "T-blind-1")?.artifactDigests).toEqual([]);
			expect(plan?.boardPosts.map((p) => p.text)).toEqual(["public update"]);
			expect(plan?.redactedBoardPostCount).toBe(1);
			expect(plan?.members.find((m) => m.memberId === "builder-1")?.childSessionId).toBe("sess-open");
			expect(plan?.members.find((m) => m.memberId === "critic-ephemeral")?.childSessionId).toBeUndefined();
			expect(plan?.members.find((m) => m.memberId === "auditor-ephemeral")?.childSessionId).toBeUndefined();
			expect(plan?.members.find((m) => m.memberId === "done-critic")?.childSessionId).toBe("sess-blind-done");

			const iso = readIsolatedBlindSessions(agentDir, { projectDir: proj });
			expect(iso.ok).toBe(true);
			expect(iso.storageBackend).toBe(backend);
			expect(iso.isolatedPlanIds.has("p-blind")).toBe(true);
			expect([...iso.sessionIds].sort()).toEqual(["sess-blind-compound", "sess-blind-preset"]);

			// maxBoardPosts: 0 must return empty array (not slice(-0) returning all posts)
			const zeroPosts = readPlanBoardProjection(agentDir, "p-blind", { maxBoardPosts: 0 }).plan;
			expect(zeroPosts?.boardPosts).toEqual([]);
		});
	},
);

describe("@gyoungwe/pi-bots/store review security regressions", () => {
	it("preserves needs_review status, blocks presetBotId viewer leak on compound blind ticket, and fails closed on corrupt SQLite/JSONL/non-dir", () => {
		const agentDir = makeTempDir("pi-bots-sec-reg-");
		const proj = makeTempDir("proj-sec-reg-");
		const db = openPlanDb({ agentDir, backend: "sqlite" });
		try {
			const tickets = [
				makeTicket({
					ticketId: "T-blind-comp",
					planId: "p-sec",
					kind: "blind_review",
					status: "running",
					botId: "auditor:T-blind-comp",
					blindVisibility: "isolated",
				}),
			];
			db.createPlan(makePlan({ planId: "p-sec", projectDir: proj }, tickets), tickets);
			db.putMember(
				"p-sec",
				makeMember({
					memberId: "auditor-eph",
					presetBotId: "auditor",
					status: "needs_review",
					childSessionId: "sess-secret-comp",
				}),
			);
		} finally {
			db.close();
		}

		// Plain "auditor" must NOT see childSessionId of a compound "auditor:T-blind-comp" blind ticket
		const projected = readPlanBoardProjection(agentDir, "p-sec", { authorizedViewerId: "auditor" }).plan;
		expect(projected?.members[0]?.status).toBe("needs_review");
		expect(projected?.members[0]?.childSessionId).toBeUndefined();

		// Corrupt SQLite payload_json must fail closed (ok: false) instead of dropping blind isolation
		const rawSql = new DatabaseSync(join(agentDir, "pi-bots", "plans.sqlite"));
		try {
			rawSql
				.prepare("UPDATE tickets SET payload_json = ? WHERE ticket_id = ?")
				.run("{broken", "T-blind-comp");
		} finally {
			rawSql.close();
		}
		expect(readPlanBoardProjection(agentDir, "p-sec").ok).toBe(false);
		expect(readIsolatedBlindSessions(agentDir).ok).toBe(false);

		// Corrupt JSONL collection type must fail closed (ok: false)
		const jsonlDir = makeTempDir("pi-bots-jsonl-bad-");
		mkdirSync(join(jsonlDir, "pi-bots"), { recursive: true });
		writeFileSync(
			join(jsonlDir, "pi-bots", "plans-ledger.json"),
			JSON.stringify({ version: 1, plans: { p1: { planId: "p1", title: "P1" } }, tickets: "corrupt" }),
		);
		expect(readIsolatedBlindSessions(jsonlDir).ok).toBe(false);
		expect(listPlanBoardProjections(jsonlDir).ok).toBe(false);

		// Non-directory file at pi-bots must fail closed in hasPlanStoreFiles without ENOTDIR crash
		const fileAgent = makeTempDir("pi-bots-nondir-");
		writeFileSync(join(fileAgent, "pi-bots"), "not-a-dir");
		expect(hasPlanStoreFiles(fileAgent)).toBe(true);
		expect(readGroupedPlansOverview(fileAgent)).toEqual({ ok: false, groups: [] });

		// Legacy .drone-runs fallback must reject path-traversal planId
		const travDir = makeTempDir("pi-bots-trav-");
		const travProj = makeTempDir("proj-trav-");
		mkdirSync(join(travDir, "pi-bots"), { recursive: true });
		mkdirSync(join(travProj, ".drone-runs", "legit"), { recursive: true });
		writeFileSync(
			join(travDir, "pi-bots", "plans-ledger.json"),
			JSON.stringify({ version: 1, plans: { bad: { planId: "x/../legit", title: "Bad" } }, tickets: {} }),
		);
		expect(readGroupedPlansOverview(travDir, { projectDir: travProj })).toEqual({ ok: true, groups: [] });
	});
});
