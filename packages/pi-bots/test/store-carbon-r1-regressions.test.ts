import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { listPlanBoardProjections, readHandoffLedgerEntry, readHandoffsLedger } from "../src/store.js";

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

const C1_SQLITE_SECRETS = [
	"LEAK_SQLITE_BLOB_COL",
	"LEAK_2_DONE_COL_VS_NONSTR_PAY",
	"LEAK_3_ARRAY_PAY",
	"LEAK_4_BLANK_COL_UNISOLATED",
	"LEAK_5_NONSTR_PAY_UNISOLATED",
	"LEAK_6_ZWSP_AUTHOR_BLIND_ASSIGNEE",
	"LEAK_7_ISO_MEMBER_NO_TICKET",
	"LEAK_8_COMPOUND_ASSIGNEE_NO_TICKET",
	"LEAK_SQLITE_RAW_PROTO",
	"LEAK_10_AUTHOR_CONFLICT",
];

const C1_SQLITE_ROWS: ReadonlyArray<[number, string, string | Uint8Array | null, number, string]> = [
	[1, "m-visible", Buffer.from("T-ISO"), 1, '{"ticketId":"T-DONE","text":"LEAK_SQLITE_BLOB_COL"}'],
	[2, "m-visible", "T-DONE", 1, '{"ticketId":999,"text":"LEAK_2_DONE_COL_VS_NONSTR_PAY"}'],
	[3, "m-visible", "T-DONE", 1, '{"ticketId":["T-DONE"],"text":"LEAK_3_ARRAY_PAY"}'],
	[4, "m-visible", "", 0, '{"text":"LEAK_4_BLANK_COL_UNISOLATED"}'],
	[5, "m-visible", null, 0, '{"ticketId":123,"text":"LEAK_5_NONSTR_PAY_UNISOLATED"}'],
	[6, "\u200b", null, 0, '{"authorId":"m-assignee","text":"LEAK_6_ZWSP_AUTHOR_BLIND_ASSIGNEE"}'],
	[7, "m-iso-ephem", null, 0, '{"text":"LEAK_7_ISO_MEMBER_NO_TICKET"}'],
	[8, "m-compound", null, 0, '{"text":"LEAK_8_COMPOUND_ASSIGNEE_NO_TICKET"}'],
	[
		9,
		"m-visible",
		null,
		0,
		'{"__proto__":{"ticketId":"T-ISO","isolated":true},"text":"LEAK_SQLITE_RAW_PROTO"}',
	],
	[10, "m-visible", null, 0, '{"authorId":"m-assignee","text":"LEAK_10_AUTHOR_CONFLICT"}'],
	[11, "m-visible", "T-DONE", 1, '{"ticketId":"T-DONE","text":"LEGIT_REVEALED_DONE"}'],
];

const C1_SQLITE_TICKETS: ReadonlyArray<[string, string, Record<string, unknown>]> = [
	["T-ISO", "running", { ticketId: "T-ISO", assigneeBotId: "m-assignee" }],
	["T-COMP", "running", { ticketId: "T-COMP", botId: "m-compound:T-COMP" }],
	["T-DONE", "done", { ticketId: "T-DONE" }],
];

function seedCarbonR1Sqlite(dbPath: string, projectDir: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(SQLITE_SCHEMA);
		const ts = "2026-12-24T02:00:00Z";
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-c1",
			"swarm-c1",
			"Carbon R1 Audit",
			"c".repeat(64),
			"active",
			1000,
			100,
			projectDir,
			ts,
			ts,
		);
		const insT = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		for (const [id, st, payload] of C1_SQLITE_TICKETS) {
			insT.run("plan-c1", id, "blind_review", st, 0, 2, "isolated", 0, JSON.stringify(payload), ts, ts);
		}
		const insM = db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?)");
		insM.run("plan-c1", "m-iso-ephem", "working", 1, JSON.stringify({ isolated: true }), ts, ts);
		insM.run("plan-c1", "m-visible", "working", 1, JSON.stringify({ currentTicketId: "T-DONE" }), ts, ts);
		const insP = db.prepare("INSERT INTO swarm_board_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
		for (const [seq, author, tid, iso, json] of C1_SQLITE_ROWS) {
			insP.run("plan-c1", seq, author, "review", tid, iso, json, ts);
		}
	} finally {
		db.close();
	}
}

const C2_BAD_HANDOFFS: Record<string, string> = {
	"ho-proto": '{"id":"ho-proto","summary":"ok","__proto__":{"polluted":true}}',
	"ho-ctor": '{"id":"ho-ctor","summary":"ok","constructor":{"bad":1}}',
	"ho-nested-proto": '{"id":"ho-nested-proto","summary":"ok","evidence":[{"path":"a","__proto__":{"x":1}}]}',
	"ho-bad-ev-num": '{"id":"ho-bad-ev-num","summary":"ok","evidence":[123]}',
	"ho-bad-ev-path": '{"id":"ho-bad-ev-path","summary":"ok","evidence":[{"path":456}]}',
	"ho-bad-find-str": '{"id":"ho-bad-find-str","summary":"ok","findings":["not-an-object"]}',
	"ho-bad-find-ev": '{"id":"ho-bad-find-ev","summary":"ok","findings":[{"message":"m","evidence":"bad"}]}',
	"ho-bad-rev": '{"id":"ho-bad-rev","summary":"ok","reviewedFiles":[{"path":null,"sha256":789}]}',
	"ho-bad-cand":
		'{"id":"ho-bad-cand","summary":"ok","candidates":[{"id":"1","kind":"k","title":"t","summary":"s","status":"bogus"}]}',
	"ho-bad-taint": '{"id":"ho-bad-taint","summary":"ok","taintSources":"not-an-array"}',
	"ho-bad-tainted": '{"id":"ho-bad-tainted","summary":"ok","tainted":"yes"}',
	"ho-bad-drop": '{"id":"ho-bad-drop","summary":"ok","droppedWithoutEvidence":-1}',
};

describe("Carbon R1 C1: fail-closed board post redaction", () => {
	it("blocks SQLite BLOB, non-string, array, blank col, proto key, ZWSP/conflict author, and isolated/compound member posts", () => {
		const root = makeTempDir("pi-bots-c1-sql-");
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
		seedCarbonR1Sqlite(join(agentDir, "pi-bots", "plans.sqlite"), root);

		const res = listPlanBoardProjections(agentDir);
		expect(res.ok).toBe(true);
		const plan = res.plans[0];
		expect(plan?.redactedBoardPostCount).toBe(10);
		expect(plan?.boardPosts.map((p) => p.seq)).toEqual([11]);
		expect(plan?.boardPosts[0]?.text).toBe("LEGIT_REVEALED_DONE");
		const dumped = JSON.stringify(plan);
		for (const secret of C1_SQLITE_SECRETS) expect(dumped).not.toContain(secret);
	});

	it("blocks JSONL blank ticketId conflict, array/non-string ticketId, proto key, and isolated member posts", () => {
		const agentDir = makeTempDir("pi-bots-c1-jl-");
		mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
		const rawLedger = `{
			"version": 1,
			"plans": { "p1": { "planId": "p1", "title": "JSONL C1", "status": "active" } },
			"tickets": [
				{ "ticketId": "T-ISO", "planId": "p1", "kind": "blind_review", "status": "running", "blindVisibility": "isolated" },
				{ "ticketId": "T-DONE", "planId": "p1", "kind": "blind_review", "status": "done", "blindVisibility": "isolated" }
			],
			"members": [
				{ "memberId": "m-iso-ephem", "planId": "p1", "status": "working", "isolated": true }
			],
			"boardPosts": [
				{ "seq": 1, "planId": "p1", "authorId": "m-ok", "ticketId": "", "ticket_id": "T-DONE", "isolated": true, "text": "LEAK_JL1" },
				{ "seq": 2, "planId": "p1", "authorId": "m-ok", "ticketId": ["T-DONE"], "isolated": true, "text": "LEAK_JL2" },
				{ "seq": 3, "planId": "p1", "authorId": "m-ok", "ticketId": 123, "text": "LEAK_JL3" },
				{ "seq": 4, "planId": "p1", "authorId": "m-ok", "__proto__": { "ticketId": "T-ISO" }, "text": "LEAK_JL4" },
				{ "seq": 5, "planId": "p1", "authorId": "m-ok", "ticketId": null, "ticket_id": "T-DONE", "isolated": true, "text": "LEAK_JL5" },
				{ "seq": 6, "planId": "p1", "authorId": "m-iso-ephem", "text": "LEAK_JL6" },
				{ "seq": 7, "planId": "p1", "authorId": "m-ok", "ticketId": "T-DONE", "isolated": true, "text": "LEGIT_JL7" }
			]
		}`;
		writeFileSync(join(agentDir, "pi-bots", "plans-ledger.json"), rawLedger);

		const res = listPlanBoardProjections(agentDir);
		expect(res.ok).toBe(true);
		expect(res.plans[0]?.redactedBoardPostCount).toBe(6);
		expect(res.plans[0]?.boardPosts.map((p) => p.text)).toEqual(["LEGIT_JL7"]);
		const dumped = JSON.stringify(res.plans[0]);
		for (const secret of ["LEAK_JL1", "LEAK_JL2", "LEAK_JL3", "LEAK_JL4", "LEAK_JL5", "LEAK_JL6"]) {
			expect(dumped).not.toContain(secret);
		}
	});
});

describe("Carbon R1 C2: handoff prototype pollution and nested item validation", () => {
	it("rejects own proto/constructor keys and malformed nested arrays while accepting valid structured records", () => {
		const agentDir = makeTempDir("pi-bots-c2-");
		const dir = join(agentDir, "pi-bots", "handoffs");
		mkdirSync(dir, { recursive: true });
		for (const [id, json] of Object.entries(C2_BAD_HANDOFFS)) {
			writeFileSync(join(dir, `${id}.json`), json);
		}
		writeFileSync(
			join(dir, "ho-valid.json"),
			JSON.stringify({
				v: 2,
				id: "ho-valid",
				runId: "r-valid",
				verdict: "pass",
				outcome: "succeeded",
				summary: "valid structured receipt",
				evidence: [{ path: "src/a.ts", lineStart: 1, lineEnd: 5 }],
				findings: [{ message: "note", severity: "low", evidence: [{ path: "src/a.ts" }] }],
				reviewedFiles: [{ path: "src/a.ts", sha256: "a".repeat(64) }],
				candidates: [{ id: "c1", kind: "fact", title: "T", summary: "S", status: "pending" }],
				taintSources: ["web"],
				tainted: false,
			}),
		);

		for (const id of Object.keys(C2_BAD_HANDOFFS)) {
			expect(readHandoffLedgerEntry(agentDir, id).handoff).toBeUndefined();
		}
		const valid = readHandoffLedgerEntry(agentDir, "ho-valid");
		expect(valid.ok).toBe(true);
		expect(valid.handoff?.id).toBe("ho-valid");

		const listed = readHandoffsLedger(agentDir);
		expect(listed.ok).toBe(true);
		expect(listed.handoffs.map((h) => h.id)).toEqual(["ho-valid"]);
	});
});

describe("Carbon R2 C2-R2: legacy v1 handoff optional-field validation and v2-field stripping", () => {
	it("rejects malformed v1 optional fields and strips unauthenticated v2 trust/taint fields", () => {
		const agentDir = makeTempDir("pi-bots-c2-v1-");
		const dir = join(agentDir, "pi-bots", "handoffs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "ho-v1-malformed.json"),
			JSON.stringify({
				v: 1,
				id: "ho-v1-malformed",
				summary: "legacy v1 malformed",
				taintSources: [123, null],
				tainted: "not-a-boolean",
				trustTier: "forged_tier",
				generation: -99,
				attemptId: 12345,
			}),
		);
		writeFileSync(
			join(dir, "ho-v1-smuggle.json"),
			JSON.stringify({
				v: 1,
				id: "ho-v1-smuggle",
				summary: "legacy v1 with unauthenticated v2 fields",
				taintSources: ["web"],
				tainted: false,
				trustTier: "internal",
				generation: 3,
				attemptId: "att-1",
			}),
		);

		expect(readHandoffLedgerEntry(agentDir, "ho-v1-malformed").handoff).toBeUndefined();
		const smuggled = readHandoffLedgerEntry(agentDir, "ho-v1-smuggle").handoff;
		expect(smuggled).toBeDefined();
		expect(smuggled?.signatureVersion).toBe(1);
		expect(smuggled?.taintSources).toBeUndefined();
		expect(smuggled?.tainted).toBeUndefined();
		expect(smuggled?.trustTier).toBeUndefined();
		expect(smuggled?.generation).toBeUndefined();
		expect(smuggled?.attemptId).toBeUndefined();
	});
});
