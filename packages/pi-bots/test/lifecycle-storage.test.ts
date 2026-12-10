import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readHandoff, saveHandoff } from "../src/store/handoffs.js";
import { compareAndSetRunRecord } from "../src/store/runs.js";
import type { HandoffRecord, HandoffRecordV1, RunRecord } from "../src/types.js";
import { handoffSignaturePayload, normalizeHandoffRecord } from "../src/types-receipt.js";

const testState = { activeDirectory: "", previousAgentDirectory: undefined as string | undefined };

beforeEach(() => {
	testState.activeDirectory = mkdtempSync(join(tmpdir(), "pi-bots-lifecycle-"));
	testState.previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = testState.activeDirectory;
	mkdirSync(join(testState.activeDirectory, "pi-bots", "handoffs"), { recursive: true });
});

afterEach(() => {
	if (testState.previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = testState.previousAgentDirectory;
	rmSync(testState.activeDirectory, { recursive: true, force: true });
});

const legacyRecord: HandoffRecordV1 = {
	v: 1,
	id: "ho-legacy",
	runId: "run-1",
	rootRunId: "root-1",
	botId: "scout",
	isReview: false,
	bundledReview: false,
	verdict: "issue",
	summary: "Old report",
	evidence: [{ path: "report.md" }],
	findings: [],
	droppedWithoutEvidence: 0,
	candidates: [],
	reviewedFiles: [],
	signed: false,
	createdAt: "2026-01-01T00:00:00.000Z",
};

it("reads v1 handoffs with lifecycle defaults", () => {
	const path = join(testState.activeDirectory, "pi-bots", "handoffs", "ho-legacy.json");
	writeFileSync(path, JSON.stringify(legacyRecord));

	expect(readHandoff("ho-legacy", testState.activeDirectory)).toMatchObject({
		v: 2,
		outcome: "succeeded",
		reportSource: "child",
	});
});

it("keeps legacy signatures on the historical payload and ignores unauthenticated v2 fields", () => {
	const signedLegacy = {
		...legacyRecord,
		verdict: "pass" as const,
		signed: true,
		signature: "legacy-signature",
	};
	const normalized = normalizeHandoffRecord({
		...signedLegacy,
		outcome: "failed",
		reportSource: "system",
		lastOutput: "untrusted",
	});
	if (!normalized) throw new Error("Expected the v1 receipt to normalize.");

	expect(normalized).toMatchObject({ outcome: "succeeded", reportSource: "child" });
	expect(normalized.lastOutput).toBeUndefined();
	expect(handoffSignaturePayload(normalized)).toEqual({
		id: signedLegacy.id,
		runId: signedLegacy.runId,
		botId: signedLegacy.botId,
		verdict: signedLegacy.verdict,
		reviewedFiles: signedLegacy.reviewedFiles,
	});
	expect(normalizeHandoffRecord({ ...normalized, v: 2 })).toBeUndefined();

	saveHandoff(normalized, testState.activeDirectory);
	const persisted = JSON.parse(
		readFileSync(join(testState.activeDirectory, "pi-bots", "handoffs", "ho-legacy.json"), "utf8"),
	) as { v: number; reportSource?: string };
	expect(persisted).toMatchObject({ v: 1 });
	expect(persisted.reportSource).toBeUndefined();
});

it("round-trips a system failure receipt without file evidence", () => {
	const record: HandoffRecord = {
		...legacyRecord,
		v: 2,
		id: "ho-system",
		verdict: "issue",
		evidence: [],
		outcome: "failed",
		reportSource: "system",
		lastOutput: "redacted tail",
	};
	saveHandoff(record, testState.activeDirectory);

	expect(readHandoff("ho-system", testState.activeDirectory)).toMatchObject({
		outcome: "failed",
		reportSource: "system",
		evidence: [],
	});
});

it("rejects system receipts that claim success or file evidence", () => {
	const systemReceipt = {
		...legacyRecord,
		v: 2,
		outcome: "failed",
		reportSource: "system",
		evidence: [],
	};
	expect(normalizeHandoffRecord({ ...systemReceipt, verdict: "pass" })).toBeUndefined();
	expect(
		normalizeHandoffRecord({ ...systemReceipt, evidence: [{ path: "fabricated.txt" }] }),
	).toBeUndefined();
});

it("rejects a stale terminal write after a newer revision resumes the run", () => {
	const initial = makeRunRecord();
	compareAndSetRunRecord(
		initial.runId,
		0,
		{ ...initial, state: "running", revision: 1 },
		testState.activeDirectory,
	);
	compareAndSetRunRecord(
		initial.runId,
		1,
		{ ...initial, state: "needs_input", revision: 2 },
		testState.activeDirectory,
	);

	const staleWrite = compareAndSetRunRecord(
		initial.runId,
		1,
		{ ...initial, state: "finished", status: "completed", revision: 2 },
		testState.activeDirectory,
	);

	expect(staleWrite).toBe(false);
});

function makeRunRecord(): RunRecord {
	return {
		v: 1,
		runId: "run-1",
		rootRunId: "root-1",
		sessionId: "session-1",
		from: "main",
		to: "scout",
		depth: 1,
		round: 1,
		status: "running",
		cwd: testState.activeDirectory,
		task: "Inspect",
		tokenUsage: 0,
		startedAt: "2026-01-01T00:00:00.000Z",
		state: "queued",
		revision: 0,
	};
}
