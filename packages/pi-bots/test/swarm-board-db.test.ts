import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import type { ResearchSwarmMemberSnapshot } from "../src/swarm/swarm-board-schema.js";
import { computePlanHash, type ResearchPlan } from "../src/swarm/ticket-schema.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-swarm-board-db-"));
	tempDirs.push(dir);
	return dir;
}

function makePlan(planId: string): ResearchPlan {
	const now = "2026-12-17T00:00:00.000Z";
	return {
		planId,
		swarmId: `swarm-${planId}`,
		title: `Plan ${planId}`,
		planHash: computePlanHash([]),
		status: "active",
		rootBudgetLimit: 50000,
		rootBudgetUsed: 0,
		createdAt: now,
		updatedAt: now,
	};
}

function makeMember(
	memberId: string,
	status: ResearchSwarmMemberSnapshot["status"] = "idle",
): ResearchSwarmMemberSnapshot {
	const now = "2026-12-17T00:00:01.000Z";
	return {
		memberId,
		displayName: `Worker ${memberId}`,
		roleSummary: `Handles ${memberId}`,
		brief: `Own files under runs/${memberId}/ only.`,
		ephemeral: true,
		status,
		capabilities: { exec: true, egress: false },
		spawnedAt: now,
		updatedAt: now,
	};
}

function seedBoardData(db: PlanDb): void {
	db.createPlan(makePlan("plan-1"), []);
	db.createPlan(makePlan("plan-2"), []);
	db.putMember("plan-1", makeMember("busco-qc", "working"));
	db.putMember("plan-1", makeMember("blind-verifier", "idle"));
	db.putMember("plan-2", makeMember("downloader", "working"));
	const p1 = db.appendBoardPost("plan-1", {
		planId: "plan-1",
		authorId: "coordinator",
		targetIds: ["busco-qc"],
		kind: "brief",
		text: "Start BUSCO QC on assembly v1",
		createdAt: "2026-12-17T00:00:02.000Z",
	});
	const p2 = db.appendBoardPost("plan-1", {
		planId: "plan-1",
		authorId: "blind-verifier",
		targetIds: ["coordinator"],
		kind: "review",
		ticketId: "t1:blind_review",
		text: "Confidential blind draft",
		isolated: true,
		createdAt: "2026-12-17T00:00:03.000Z",
	});
	const p3 = db.appendBoardPost("plan-1", {
		planId: "plan-1",
		authorId: "busco-qc",
		targetIds: ["coordinator"],
		kind: "handoff",
		text: "BUSCO complete 98.4%",
		createdAt: "2026-12-17T00:00:04.000Z",
	});
	const other = db.appendBoardPost("plan-2", {
		planId: "plan-2",
		authorId: "coordinator",
		targetIds: ["downloader"],
		kind: "brief",
		text: "Fetch SRA runs",
		createdAt: "2026-12-17T00:00:05.000Z",
	});
	expect([p1.seq, p2.seq, p3.seq, other.seq]).toEqual([1, 2, 3, 1]);
	db.putMember("plan-1", {
		...makeMember("busco-qc", "done"),
		stoppedAt: "2026-12-17T00:05:00.000Z",
		updatedAt: "2026-12-17T00:05:00.000Z",
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe.each<PlanDbBackendKind>(["sqlite", "jsonl"])("PlanDb swarm board (%s backend)", (backend) => {
	it("persists swarm_members and monotonic swarm_board_posts across reopen", () => {
		const dataDir = makeTempDir();
		const db1 = openPlanDb({ dataDir, backend });
		expect(db1.backend).toBe(backend);
		seedBoardData(db1);
		db1.close();

		const db2 = openPlanDb({ dataDir, backend });
		try {
			const members = db2.listMembers("plan-1");
			expect(members.map((m) => [m.memberId, m.status])).toEqual([
				["blind-verifier", "idle"],
				["busco-qc", "done"],
			]);
			expect(db2.getMember("plan-1", "busco-qc")?.stoppedAt).toBe("2026-12-17T00:05:00.000Z");
			expect(db2.listBoardPosts("plan-1").map((p) => p.seq)).toEqual([1, 3]);
			expect(db2.listBoardPosts("plan-1", { includeIsolated: true }).map((p) => p.seq)).toEqual([1, 2, 3]);
			expect(
				db2.listBoardPosts("plan-1", { sinceSeq: 1, includeIsolated: true, limit: 1 }).map((p) => p.seq),
			).toEqual([2]);
			const p4 = db2.appendBoardPost("plan-1", {
				planId: "plan-1",
				authorId: "coordinator",
				targetIds: [],
				kind: "system",
				text: "Plan completed",
				createdAt: "2026-12-17T00:06:00.000Z",
			});
			expect(p4.seq).toBe(4);
		} finally {
			db2.close();
		}
	});
});

describe("JSONL ledger format & legacy compatibility", () => {
	it("stores members and boardPosts with expected keys and reads legacy files without them", () => {
		const dataDir = makeTempDir();
		const ledgerPath = join(dataDir, "plans-ledger.json");
		writeFileSync(
			ledgerPath,
			JSON.stringify({
				version: 1,
				plans: { "legacy-1": makePlan("legacy-1") },
				tickets: {},
				deliveries: {},
			}),
			"utf8",
		);
		const db = openPlanDb({ dataDir, backend: "jsonl" });
		try {
			expect(db.listMembers("legacy-1")).toEqual([]);
			expect(db.listBoardPosts("legacy-1")).toEqual([]);
			db.putMember("legacy-1", makeMember("hic-scaffold", "working"));
			db.appendBoardPost("legacy-1", {
				planId: "legacy-1",
				authorId: "coordinator",
				targetIds: ["hic-scaffold"],
				kind: "brief",
				text: "Scaffold contigs",
				createdAt: "2026-12-17T00:01:00.000Z",
			});
		} finally {
			db.close();
		}
		const raw = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
			members?: Record<string, unknown>;
			boardPosts?: Record<string, unknown>;
		};
		expect(raw.members?.["legacy-1\u0000hic-scaffold"]).toBeDefined();
		expect(raw.boardPosts?.["legacy-1:1"]).toBeDefined();
	});
});
