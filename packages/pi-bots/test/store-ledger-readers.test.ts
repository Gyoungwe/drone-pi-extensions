import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveHandoff } from "../src/store/handoffs.js";
import { saveBotMessage } from "../src/store/messages.js";
import { writeRunRecord } from "../src/store/runs.js";
import {
	hasPlanStoreFiles,
	readBotRuntimeLedger,
	readGroupedPlansOverview,
	readHandoffLedgerEntry,
	readHandoffsLedger,
	readIsolatedBlindSessions,
	readMessagesLedger,
	readPlanBoardProjection,
	readRunsLedger,
} from "../src/store.js";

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

function seedRuntimeLedgers(agentDir: string, proj: string): void {
	writeRunRecord(
		{
			runId: "run-1",
			rootRunId: "run-1",
			parentSessionId: "parent-1",
			sessionId: "child-1",
			from: "coordinator",
			to: "coder",
			cwd: proj,
			status: "completed",
			state: "finished",
			outcome: "succeeded",
			revision: 2,
			startedAt: NOW,
			finishedAt: "2026-12-24T01:02:00.000Z",
			handoffId: "ho-1",
		},
		agentDir,
	);
	saveHandoff(
		{
			v: 1,
			id: "ho-1",
			runId: "run-1",
			rootRunId: "run-1",
			botId: "coder",
			isReview: false,
			bundledReview: false,
			verdict: "pass",
			summary: "done cleanly",
			evidence: [],
			findings: [],
			droppedWithoutEvidence: 0,
			candidates: [],
			reviewedFiles: [],
			signed: false,
			createdAt: "2026-12-24T01:02:00.000Z",
		},
		agentDir,
	);
	writeFileSync(
		join(agentDir, "pi-bots", "handoffs", "ho-iso.json"),
		JSON.stringify({ id: "ho-iso", runId: "run-2", isolated: true }),
	);
	saveBotMessage(
		{
			version: 2,
			id: "msg-1",
			kind: "done",
			from: "coder",
			to: "coordinator",
			runId: "run-1",
			handoffId: "ho-1",
			summary: "done cleanly",
			createdAt: "2026-12-24T01:02:00.000Z",
		},
		agentDir,
	);
}

describe("@gyoungwe/pi-bots/store runtime ledger readers", () => {
	it("returns empty ledgers on missing dirs without creating files", () => {
		const missing = join(makeTempDir("pi-bots-missing-"), "nope");
		expect(readBotRuntimeLedger(missing)).toEqual({
			ok: true,
			runs: [],
			handoffs: [],
			messages: [],
			diagnostics: [],
		});
		expect(existsSync(missing)).toBe(false);
	});

	it("reads runs, handoffs, and messages ledgers safely while filtering isolated entries", () => {
		const agentDir = makeTempDir("pi-bots-ledger-");
		const proj = makeTempDir("proj-ledger-");
		seedRuntimeLedgers(agentDir, proj);

		const combined = readBotRuntimeLedger(agentDir, { projectDir: proj, parentSessionId: "parent-1" });
		expect(combined.ok).toBe(true);
		expect(combined.runs.map((r) => r.runId)).toEqual(["run-1"]);
		expect(combined.handoffs.map((h) => h.id)).toEqual(["ho-1"]);
		expect(combined.messages.map((m) => m.id)).toEqual(["msg-1"]);

		const isoEntry = readHandoffLedgerEntry(agentDir, "ho-iso");
		expect(isoEntry.ok).toBe(true);
		expect(isoEntry.isolated).toBe(true);
		expect(isoEntry.handoff).toBeUndefined();
	});
});

describe("@gyoungwe/pi-bots/store fail-closed security", () => {
	it("fails closed on symlinked stores, corrupt JSON, corrupt SQLite, and oversized ledgers", () => {
		const root = makeTempDir("pi-bots-sec-");
		const externalFile = join(root, "external.json");
		writeFileSync(externalFile, JSON.stringify({ version: 1, plans: {} }));

		const symAgent = join(root, "sym-agent");
		mkdirSync(join(symAgent, "pi-bots"), { recursive: true });
		symlinkSync(externalFile, join(symAgent, "pi-bots", "plans-ledger.json"));
		expect(readGroupedPlansOverview(symAgent)).toEqual({ ok: false, groups: [] });
		expect(readIsolatedBlindSessions(symAgent).ok).toBe(false);

		const symDirAgent = join(root, "sym-dir-agent");
		mkdirSync(symDirAgent, { recursive: true });
		symlinkSync(join(symAgent, "pi-bots"), join(symDirAgent, "pi-bots"));
		expect(hasPlanStoreFiles(symDirAgent)).toBe(true);
		expect(readGroupedPlansOverview(symDirAgent)).toEqual({ ok: false, groups: [] });

		const corruptAgent = join(root, "corrupt-agent");
		mkdirSync(join(corruptAgent, "pi-bots"), { recursive: true });
		for (const f of ["plans-ledger.json", "runs.json", "messages.json"]) {
			writeFileSync(join(corruptAgent, "pi-bots", f), "{broken");
		}
		expect(readGroupedPlansOverview(corruptAgent)).toEqual({ ok: false, groups: [] });
		expect(readPlanBoardProjection(corruptAgent, "p1")).toEqual({ ok: false, plan: null });
		expect(readRunsLedger(corruptAgent).ok).toBe(false);
		expect(readMessagesLedger(corruptAgent).ok).toBe(false);

		const corruptSqlAgent = join(root, "corrupt-sql-agent");
		mkdirSync(join(corruptSqlAgent, "pi-bots"), { recursive: true });
		writeFileSync(join(corruptSqlAgent, "pi-bots", "plans.sqlite"), "not a sqlite database");
		expect(readGroupedPlansOverview(corruptSqlAgent)).toEqual({ ok: false, groups: [] });
		expect(readIsolatedBlindSessions(corruptSqlAgent).ok).toBe(false);

		const bigAgent = join(root, "big-agent");
		mkdirSync(join(bigAgent, "pi-bots"), { recursive: true });
		writeFileSync(
			join(bigAgent, "pi-bots", "runs.json"),
			JSON.stringify({ v: 1, runs: {}, pad: "x".repeat(512) }),
		);
		const bigRes = readRunsLedger(bigAgent, { maxBytes: 128 });
		expect(bigRes.ok).toBe(false);
		expect(bigRes.diagnostics[0]?.code).toBe("file_too_large");

		const symHandoffAgent = join(root, "sym-handoff-agent");
		mkdirSync(join(symHandoffAgent, "pi-bots", "handoffs"), { recursive: true });
		symlinkSync(externalFile, join(symHandoffAgent, "pi-bots", "handoffs", "ho-sym.json"));
		expect(readHandoffLedgerEntry(symHandoffAgent, "ho-sym").ok).toBe(false);
		expect(readHandoffsLedger(symHandoffAgent).ok).toBe(false);

		const badShapeAgent = join(root, "bad-shape-handoff");
		mkdirSync(join(badShapeAgent, "pi-bots", "handoffs"), { recursive: true });
		writeFileSync(join(badShapeAgent, "pi-bots", "handoffs", "ho-arr.json"), "[]");
		const singleBad = readHandoffLedgerEntry(badShapeAgent, "ho-arr");
		expect(singleBad.ok).toBe(false);
		expect(singleBad.diagnostics[0]?.code).toBe("read_failed");
		const listBad = readHandoffsLedger(badShapeAgent);
		expect(listBad.ok).toBe(false);
		expect(listBad.diagnostics[0]?.code).toBe("read_failed");
	});
});
