import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { afterEach, expect, it } from "vitest";
import { buildDeltaFollowUpPayload, MAX_DELTA_DELIVERY_CHARS } from "../src/swarm/delivery.js";
import { exportPlanLedgerJsonl, isSyncedOrNetworkPath, openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import type { ParameterCard } from "../src/swarm/ticket-schema.js";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function mkTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const VALID_CARD: ParameterCard = {
	cardId: "card-store-1",
	studyId: "pbmc_store",
	domain: "scrna",
	parameters: [
		{
			name: "resolution",
			paperValue: 0.8,
			selectedValue: 0.8,
			diffReasonCode: "match",
			excerpt: { sourcePath: "papers/pbmc.pdf", page: 2 },
		},
	],
};

it("detects symlinks pointing to synced cloud folders and falls back to single-medium JSONL without creating sqlite", () => {
	const root = mkTempDir("pi-bots-symlink-sync-");
	const cloudTarget = join(root, "Mobile Documents", "com~apple~CloudDocs", "synced-bots");
	mkdirSync(cloudTarget, { recursive: true });
	const linkPath = join(root, "local-alias");
	symlinkSync(cloudTarget, linkPath);
	const nestedUnderLink = join(linkPath, "nested-ledger");

	expect(isSyncedOrNetworkPath(linkPath)).toBe(true);
	expect(isSyncedOrNetworkPath(nestedUnderLink)).toBe(true);
	expect(() => openPlanDb({ dataDir: nestedUnderLink, backend: "sqlite" })).toThrow(/SQLite WAL unavailable/);
	const db = openPlanDb({ dataDir: nestedUnderLink, backend: "auto" });
	try {
		expect(db.backend).toBe("jsonl");
		expect(db.fallbackReason).toBe("synced_or_network_path");
		new ResearchPlanScheduler({ db }).createPlan({
			planId: "plan-sync-fallback",
			swarmId: "swarm-sync",
			title: "Synced fallback",
			rootBudgetLimit: 1000,
			tickets: [{ ticketId: "T1", kind: "task", title: "Step 1" }],
		});
		expect(existsSync(join(nestedUnderLink, "plans.sqlite"))).toBe(false);
		expect(existsSync(join(nestedUnderLink, "plans-ledger.json"))).toBe(true);
	} finally {
		db.close();
	}
});

it("rolls back SQLite BEGIN IMMEDIATE transactions cleanly on exception and keeps budget+claim atomic", () => {
	const db = openPlanDb({ dataDir: mkTempDir("pi-bots-tx-rb-"), backend: "sqlite" });
	try {
		const sch = new ResearchPlanScheduler({ db });
		sch.createPlan({
			planId: "plan-rb",
			swarmId: "swarm-rb",
			title: "Rollback test",
			rootBudgetLimit: 1000,
			tickets: [{ ticketId: "T1", kind: "task", title: "Step 1" }],
		});
		expect(() =>
			db.transaction((tx) => {
				const plan = tx.getPlan("plan-rb");
				if (plan) tx.putPlan({ ...plan, rootBudgetUsed: 999 });
				throw new Error("simulated crash mid-tx");
			}),
		).toThrow(/simulated crash mid-tx/);
		expect(db.getPlan("plan-rb")?.rootBudgetUsed).toBe(0);
		expect(sch.claimTicket("plan-rb", "T1", "w1", "a1", 250).status).toBe("claimed");
		expect(db.getPlan("plan-rb")?.rootBudgetReserved).toBe(250);
		expect(db.getPlan("plan-rb")?.rootBudgetUsed).toBe(0);
		expect(() => sch.claimTicket("plan-rb", "T1", "w2", "a2", 300)).toThrow(/Unable to claim T1/);
		expect(db.getPlan("plan-rb")?.rootBudgetReserved).toBe(250);
	} finally {
		db.close();
	}
});

it("blocks dot-segment traversal ('.', '..'), reserved names, and hard-linked ledger.jsonl in exportPlanLedgerJsonl", () => {
	const projectDir = mkTempDir("pi-bots-proj-hl-");
	const outsideFile = join(mkTempDir("pi-bots-outside-hl-"), "victim.txt");
	writeFileSync(outsideFile, "sensitive\n", "utf8");

	expect(() => exportPlanLedgerJsonl(projectDir, "..", { event: "x", planId: "p1" })).toThrow(
		/Invalid swarmId/i,
	);
	expect(() => exportPlanLedgerJsonl(projectDir, ".", { event: "x", planId: "p1" })).toThrow(
		/Invalid swarmId/i,
	);
	expect(() => exportPlanLedgerJsonl(projectDir, "CON", { event: "x", planId: "p1" })).toThrow(
		/Invalid swarmId/i,
	);

	const swarmDir = join(projectDir, ".drone-runs", "swarm-hl");
	mkdirSync(swarmDir, { recursive: true });
	linkSync(outsideFile, join(swarmDir, "ledger.jsonl"));
	expect(() => exportPlanLedgerJsonl(projectDir, "swarm-hl", { event: "x", planId: "p1" })).toThrow(
		/unsafe/i,
	);
});

it("hides isolated sibling drafts until join, enforces transitions, recovers parked cards, and guards NaN maxChars", async () => {
	const dataDir = mkTempDir("pi-bots-blind-join-");
	let db = openPlanDb({ dataDir });
	try {
		const sch1 = new ResearchPlanScheduler({ db });
		sch1.createPlan({
			planId: "plan-bj",
			swarmId: "swarm-bj",
			title: "Blind join",
			rootBudgetLimit: 5000,
			tickets: [
				{ ticketId: "T1", kind: "task", title: "A", blindVisibility: "isolated" },
				{ ticketId: "T2", kind: "task", title: "B", blindVisibility: "isolated" },
				{ ticketId: "T3", kind: "param_card", title: "Join card", deps: ["T1", "T2"] },
				{ ticketId: "T4", kind: "task", title: "Downstream", deps: ["T3"] },
			],
		});
		await expect(
			sch1.submitArtifact("plan-bj", "T4", [{ path: "x.txt", sha256: sha256Hex("x") }]),
		).rejects.toThrow(/illegal status transition/i);
		await expect(sch1.resolveBlocker("plan-bj", "T4", "resume", "bypass")).rejects.toThrow(/not a blocker/i);

		sch1.claimTicket("plan-bj", "T1", "bot-a", "a1");
		sch1.claimTicket("plan-bj", "T2", "bot-b", "a1");
		await sch1.submitArtifact("plan-bj", "T1", [{ path: "a.json", sha256: sha256Hex("a") }], {
			summary: "Secret draft A",
		});
		const beforeJoin = sch1.getPlanStatus("plan-bj", "bot-b").tickets.find((t) => t.ticketId === "T1");
		expect(beforeJoin?.summary).toBeUndefined();
		expect(beforeJoin?.artifactDigests).toEqual([]);

		await sch1.submitArtifact("plan-bj", "T2", [{ path: "b.json", sha256: sha256Hex("b") }]);
		const afterJoin = sch1.getPlanStatus("plan-bj", "bot-b").tickets.find((t) => t.ticketId === "T1");
		expect(afterJoin?.blindVisibility).toBe("revealed");
		expect(afterJoin?.summary).toBe("Secret draft A");

		sch1.claimTicket("plan-bj", "T3", "coord", "a1");
		sch1.submitParamCard("plan-bj", "T3", VALID_CARD);
		db.close();

		db = openPlanDb({ dataDir });
		const frozen = await new ResearchPlanScheduler({ db }).confirmFreezePlan("plan-bj", "T3", "dr-owner");
		expect(frozen.carrier.tainted).toBe(false);
		expect(db.getTicket("plan-bj", "T3")?.pendingParamCard).toBeUndefined();

		const big = buildDeltaFollowUpPayload(
			"plan-bj",
			Array.from({ length: 40 }, (_, i) => ({
				ticketId: `T${i}`,
				kind: "task" as const,
				toStatus: "done" as const,
				summary: "Long summary text repeated to force truncation over 2000 characters",
			})),
			{ maxChars: Number.NaN },
		);
		expect(big.content.length).toBeLessThanOrEqual(MAX_DELTA_DELIVERY_CHARS);
	} finally {
		db.close();
	}
});

it("unblocks blind_review cleanly after round-3 submitReview blocker escalation and clears stale freeze on invalidation", async () => {
	const db = openPlanDb({ dataDir: mkTempDir("pi-bots-rev3-") });
	try {
		const sch = new ResearchPlanScheduler({ db });
		sch.createPlan({
			planId: "plan-r3",
			swarmId: "swarm-r3",
			title: "Round-3 submitReview resume",
			rootBudgetLimit: 5000,
			tickets: [
				{ ticketId: "T1", kind: "task", title: "Input" },
				{ ticketId: "T2", kind: "param_card", title: "Card", deps: ["T1"] },
				{ ticketId: "T3", kind: "task", title: "Compute", deps: ["T2"] },
				{ ticketId: "T4", kind: "blind_review", title: "Review", deps: ["T3"] },
			],
		});
		sch.claimTicket("plan-r3", "T1", "w1", "a1");
		await sch.submitArtifact("plan-r3", "T1", [{ path: "in.json", sha256: sha256Hex("in-v1") }]);
		sch.claimTicket("plan-r3", "T2", "coord", "a1");
		sch.submitParamCard("plan-r3", "T2", VALID_CARD);
		await sch.confirmFreezePlan("plan-r3", "T2", "owner");

		for (let round = 1; round <= 3; round += 1) {
			sch.claimTicket("plan-r3", "T3", "compute", `a${round}`);
			await sch.submitArtifact("plan-r3", "T3", [{ path: "out.csv", sha256: sha256Hex(`out-${round}`) }]);
			sch.claimTicket("plan-r3", "T4", "review", `r${round}`);
			await sch.submitReview("plan-r3", "T4", "review", "request_changes", `Issue round ${round}`);
		}
		expect(db.getTicket("plan-r3", "T3")?.status).toBe("blocked");
		expect(db.getTicket("plan-r3", "T4")?.status).toBe("blocked");

		await sch.resolveBlocker("plan-r3", "T3:blocker-r3", "resume", "Human approved retry");
		expect(db.getTicket("plan-r3", "T3")?.status).toBe("ready");
		expect(db.getTicket("plan-r3", "T4")?.status).toBe("invalidated");
		expect(db.getTicket("plan-r3", "T4")?.blindVisibility).toBe("isolated");

		sch.claimTicket("plan-r3", "T3", "compute", "a4");
		await sch.submitArtifact("plan-r3", "T3", [{ path: "out.csv", sha256: sha256Hex("out-4") }]);
		sch.claimTicket("plan-r3", "T4", "review", "r4");
		await sch.submitReview("plan-r3", "T4", "review", "approve", "Approved");
		expect(db.getPlan("plan-r3")?.status).toBe("completed");

		await sch.submitArtifact("plan-r3", "T1", [{ path: "in.json", sha256: sha256Hex("in-v2") }]);
		expect(db.getPlan("plan-r3")?.status).toBe("active");
		expect(db.getTicket("plan-r3", "T3")?.frozenPlanRef).toBeUndefined();
		expect(db.getTicket("plan-r3", "T4")?.blindVisibility).toBe("isolated");
	} finally {
		db.close();
	}
});
