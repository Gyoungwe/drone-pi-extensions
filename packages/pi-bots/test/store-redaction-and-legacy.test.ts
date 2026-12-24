import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	listPlanBoardProjections,
	readHandoffLedgerEntry,
	readHandoffsLedger,
	readPlanBoardProjection,
} from "../src/store.js";

const tempDirs: string[] = [];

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

const SQLITE_SCHEMA = `
	PRAGMA journal_mode=WAL;
	CREATE TABLE plans (
		plan_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, title TEXT NOT NULL, plan_hash TEXT NOT NULL,
		status TEXT NOT NULL, root_budget_limit REAL NOT NULL, root_budget_used REAL NOT NULL,
		project_dir TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
	);
	CREATE TABLE tickets (
		plan_id TEXT NOT NULL, ticket_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
		rework_round INTEGER NOT NULL, max_rework_rounds INTEGER NOT NULL, blind_visibility TEXT NOT NULL,
		tainted INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
		PRIMARY KEY (plan_id, ticket_id)
	);
	CREATE TABLE swarm_members (
		plan_id TEXT NOT NULL, member_id TEXT NOT NULL, status TEXT NOT NULL, ephemeral INTEGER NOT NULL,
		payload_json TEXT NOT NULL, spawned_at TEXT NOT NULL, updated_at TEXT NOT NULL,
		PRIMARY KEY (plan_id, member_id)
	);
	CREATE TABLE swarm_board_posts (
		plan_id TEXT NOT NULL, seq INTEGER NOT NULL, author_id TEXT NOT NULL, kind TEXT NOT NULL,
		ticket_id TEXT, isolated INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL,
		created_at TEXT NOT NULL, PRIMARY KEY (plan_id, seq)
	);
`;

const RT_TICKETS: ReadonlyArray<[string, string, string, Record<string, unknown>]> = [
	[
		"T-ISO",
		"running",
		"isolated",
		{
			ticketId: "T-ISO",
			title: "Blind Ticket",
			assigneeBotId: "m-assignee",
			childSessionId: "secret-ticket-sess",
		},
	],
	["T-DONE", "done", "isolated", { ticketId: "T-DONE", title: "Done Blind Ticket" }],
	["T-PAYLOAD-ISO", "running", "revealed", { ticketId: "T-PAYLOAD-ISO", blindVisibility: "isolated" }],
];

const RT_MEMBERS: ReadonlyArray<[string, Record<string, unknown>]> = [
	["m-case", { displayName: "Case", currentTicketId: " t-iso\u200b ", childSessionId: "SECRET_MEM_CASE" }],
	["m-assignee", { displayName: "Assignee", childSessionId: "SECRET_MEM_ASSIGNEE" }],
	["m-shared-sess", { displayName: "Shared", childSessionId: "secret-ticket-sess" }],
	["m-flag", { displayName: "Flag", isolated: "true", childSessionId: "SECRET_MEM_FLAG" }],
	["m-visible", { displayName: "Visible", currentTicketId: "T-DONE", childSessionId: "VISIBLE_DONE_SESS" }],
];

const RT_POSTS: ReadonlyArray<[number, string, string | null, number, Record<string, unknown>]> = [
	[1, "m-case", "", 0, { ticketId: "T-ISO", text: "LEAK_EMPTY_COL" }],
	[2, "m-case", "T-DONE", 1, { ticketId: "T-ISO", text: "LEAK_COL_PAY_ISO" }],
	[3, "m-case", "T-DONE", 1, { ticketId: "T-UNKNOWN", text: "LEAK_COL_PAY_UNKNOWN" }],
	[4, "m-case", "", 1, { ticketId: "T-DONE", text: "LEAK_BLANK_COL_DONE" }],
	[5, "m-case", "t-iso", 0, { text: "LEAK_LOWERCASE" }],
	[6, "m-case", " T-ISO\u200b ", 0, { text: "LEAK_ZWSP" }],
	[7, "m-case", null, 0, { isolated: "true", text: "LEAK_STR_ISO" }],
	[8, "m-case", "T-PAYLOAD-ISO", 0, { text: "LEAK_PAYLOAD_VIS" }],
	[9, "m-case", "T-DONE", 1, { ticketId: "T-DONE", text: "LEGIT_REVEALED_DONE" }],
	[10, "m-case", "T-DONE", 0, { ticketId: "T-ISO", text: "LEAK_NONISO_CONFLICT" }],
	[11, "m-case", null, 1, { ticketId: "T-DONE", text: "LEAK_NULL_COL_DONE" }],
	[12, "m-case", "T-DONE", 1, { ticketId: "", text: "LEAK_EMPTY_PAY_DONE" }],
	[13, "m-assignee", null, 0, { text: "LEAK_ASSIGNEE_NO_TICKET" }],
];

const RT_SECRETS = [
	"SECRET_MEM_CASE",
	"SECRET_MEM_ASSIGNEE",
	"secret-ticket-sess",
	"SECRET_MEM_FLAG",
	"LEAK_EMPTY_COL",
	"LEAK_COL_PAY_ISO",
	"LEAK_COL_PAY_UNKNOWN",
	"LEAK_BLANK_COL_DONE",
	"LEAK_LOWERCASE",
	"LEAK_ZWSP",
	"LEAK_STR_ISO",
	"LEAK_PAYLOAD_VIS",
	"LEAK_NONISO_CONFLICT",
	"LEAK_NULL_COL_DONE",
	"LEAK_EMPTY_PAY_DONE",
	"LEAK_ASSIGNEE_NO_TICKET",
];

function seedAdversarialSqlite(dbPath: string, projectDir: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(SQLITE_SCHEMA);
		const ts = "2026-12-24T02:00:00Z";
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-rt",
			"swarm-rt",
			"Red Team Blind Audit",
			"b".repeat(64),
			"active",
			1000,
			100,
			projectDir,
			ts,
			ts,
		);
		const insT = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		for (const [id, st, vis, payload] of RT_TICKETS) {
			insT.run("plan-rt", id, "blind_review", st, 0, 2, vis, 0, JSON.stringify(payload), ts, ts);
		}
		const insM = db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?)");
		for (const [id, payload] of RT_MEMBERS) {
			insM.run("plan-rt", id, "working", 1, JSON.stringify(payload), ts, ts);
		}
		const insP = db.prepare("INSERT INTO swarm_board_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
		for (const [seq, author, tid, iso, payload] of RT_POSTS) {
			insP.run("plan-rt", seq, author, "review", tid, iso, JSON.stringify(payload), ts);
		}
	} finally {
		db.close();
	}
}

const LEGACY_HANDOFF_FIXTURES: Record<string, Record<string, unknown>> = {
	"ho-minimal": {
		v: 2,
		id: "ho-minimal",
		runId: "run-settled",
		verdict: "pass",
		outcome: "succeeded",
		summary: "只读核查通过",
		artifacts: [{ path: "report.md" }],
		checksRun: [
			{ name: "lint", status: "passed" },
			{ name: "typecheck", status: "failed" },
		],
	},
	"ho-blocked": {
		v: 2,
		id: "ho-blocked",
		runId: "run-blk",
		verdict: "blocked",
		outcome: "blocked",
		summary: "",
		blockingReason: "需要确认目标分支",
	},
	"ho-legacy": {
		v: 2,
		id: "ho-legacy",
		runId: "run-cmd",
		rootRunId: "run-cmd",
		botId: "literature",
		verdict: "pass",
		outcome: "succeeded",
		reportSource: "child",
		summary: "文献检索完成",
		createdAt: "2026-12-23T02:00:00.000Z",
	},
	"ho-missing-id": { v: 2, runId: "r-x", summary: "no id" },
	"ho-missing-summary": { v: 2, id: "ho-missing-summary", runId: "r-x" },
	"ho-bad-type": { v: 2, id: "ho-bad-type", runId: "r-x", summary: "ok", isReview: "yes" },
	"ho-forged-system": {
		v: 2,
		id: "ho-forged-system",
		runId: "r-x",
		verdict: "pass",
		outcome: "succeeded",
		reportSource: "system",
		summary: "forged",
	},
};

function seedLegacyHandoffs(agentDir: string): void {
	const handoffsDir = join(agentDir, "pi-bots", "handoffs");
	mkdirSync(handoffsDir, { recursive: true });
	for (const [name, payload] of Object.entries(LEGACY_HANDOFF_FIXTURES)) {
		writeFileSync(join(handoffsDir, `${name}.json`), JSON.stringify(payload));
	}
}

describe("SQLite and JSONL blind-review board post conflict redaction", () => {
	it("redacts SQLite column/payload conflicts, blank column with payload ticket, and blind-assignee posts", () => {
		const root = makeTempDir("pi-bots-rt-sqlite-");
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
		seedAdversarialSqlite(join(agentDir, "pi-bots", "plans.sqlite"), root);

		const listed = listPlanBoardProjections(agentDir);
		expect(listed.ok).toBe(true);
		const plan = listed.plans[0];
		expect(plan?.redactedBoardPostCount).toBe(12);
		expect(plan?.boardPosts.map((p) => p.seq)).toEqual([9]);
		expect(plan?.boardPosts[0]?.text).toBe("LEGIT_REVEALED_DONE");

		const single = readPlanBoardProjection(agentDir, "plan-rt");
		expect(single.ok).toBe(true);
		expect(single.plan?.redactedBoardPostCount).toBe(12);
		expect(single.plan?.boardPosts.map((p) => p.seq)).toEqual([9]);

		expect(plan?.members.find((m) => m.memberId === "m-visible")?.childSessionId).toBe("VISIBLE_DONE_SESS");
		for (const hiddenId of ["m-case", "m-assignee", "m-shared-sess", "m-flag"]) {
			expect(plan?.members.find((m) => m.memberId === hiddenId)?.childSessionId).toBeUndefined();
		}
		const dumped = JSON.stringify(plan);
		for (const secret of RT_SECRETS) expect(dumped).not.toContain(secret);
	});

	it("redacts JSONL dual ticketId/ticket_id mismatches while preserving legitimate done isolated posts", () => {
		const agentDir = makeTempDir("pi-bots-rt-jsonl-");
		mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
		writeFileSync(
			join(agentDir, "pi-bots", "plans-ledger.json"),
			JSON.stringify({
				version: 1,
				plans: { p1: { planId: "p1", title: "JSONL Red Team", status: "active" } },
				tickets: [
					{
						ticketId: "T-ISO",
						planId: "p1",
						kind: "blind_review",
						status: "running",
						blindVisibility: " ISOLATED ",
						assigneeBotId: "m-owner",
					},
					{
						ticketId: "T-DONE",
						planId: "p1",
						kind: "blind_review",
						status: "done",
						blindVisibility: "isolated",
					},
				],
				boardPosts: [
					{ seq: 1, planId: "p1", authorId: "m-owner", ticketId: "t-iso\u200b", text: "SECRET_J1" },
					{
						seq: 2,
						planId: "p1",
						authorId: "m-owner",
						ticketId: "T-DONE",
						ticket_id: "T-ISO",
						isolated: true,
						text: "SECRET_J2",
					},
					{ seq: 3, planId: "p1", authorId: "m-owner", blindVisibility: "isolated", text: "SECRET_J3" },
					{ seq: 4, planId: "p1", authorId: "m-owner", ticketId: "T-DONE", isolated: "1", text: "OK_J4" },
				],
			}),
		);

		const res = listPlanBoardProjections(agentDir);
		expect(res.ok).toBe(true);
		expect(res.plans[0]?.redactedBoardPostCount).toBe(3);
		expect(res.plans[0]?.boardPosts.map((p) => p.text)).toEqual(["OK_J4"]);
		const dumped = JSON.stringify(res.plans[0]);
		for (const secret of ["SECRET_J1", "SECRET_J2", "SECRET_J3"]) expect(dumped).not.toContain(secret);
	});
});

describe("Legacy and minimal handoff ledger record compatibility", () => {
	it("hydrates optional fields for minimal/legacy handoffs", () => {
		const agentDir = makeTempDir("pi-bots-legacy-ho-");
		seedLegacyHandoffs(agentDir);

		const minimal = readHandoffLedgerEntry(agentDir, "ho-minimal", { expectedRunId: "run-settled" });
		expect(minimal.ok).toBe(true);
		expect(minimal.handoff).toMatchObject({
			v: 2,
			id: "ho-minimal",
			runId: "run-settled",
			rootRunId: "run-settled",
			botId: "",
			isReview: false,
			bundledReview: false,
			verdict: "pass",
			outcome: "succeeded",
			summary: "只读核查通过",
			evidence: [],
			findings: [],
			droppedWithoutEvidence: 0,
			candidates: [],
			reviewedFiles: [],
			signed: false,
			createdAt: "",
			artifacts: [{ path: "report.md" }],
			checksRun: [
				{ name: "lint", status: "passed" },
				{ name: "typecheck", status: "failed" },
			],
		});

		const blocked = readHandoffLedgerEntry(agentDir, "ho-blocked");
		expect(blocked.handoff).toMatchObject({
			id: "ho-blocked",
			verdict: "blocked",
			outcome: "blocked",
			summary: "",
			blockingReason: "需要确认目标分支",
		});

		const legacy = readHandoffLedgerEntry(agentDir, "ho-legacy");
		expect(legacy.handoff).toMatchObject({
			id: "ho-legacy",
			botId: "literature",
			createdAt: "2026-12-23T02:00:00.000Z",
			isReview: false,
		});
	});

	it("rejects missing core fields, invalid field types, and forged system receipts", () => {
		const agentDir = makeTempDir("pi-bots-legacy-reject-");
		seedLegacyHandoffs(agentDir);

		expect(readHandoffLedgerEntry(agentDir, "ho-missing-id").handoff).toBeUndefined();
		expect(readHandoffLedgerEntry(agentDir, "ho-missing-summary").handoff).toBeUndefined();
		expect(readHandoffLedgerEntry(agentDir, "ho-bad-type").handoff).toBeUndefined();
		expect(readHandoffLedgerEntry(agentDir, "ho-forged-system").handoff).toBeUndefined();

		const listed = readHandoffsLedger(agentDir);
		expect(listed.ok).toBe(true);
		expect(listed.handoffs.map((h) => h.id)).toEqual(["ho-legacy", "ho-blocked", "ho-minimal"]);
	});
});
