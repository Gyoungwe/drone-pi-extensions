import { generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readHandoff } from "../src/store/handoffs.js";
import { validateScientificAudit } from "../src/tools/scientific-audit-validate.js";
import { handoffSignaturePayload, normalizeHandoffRecord } from "../src/types-receipt.js";
import { createFakeHost } from "./fake-host.js";

const envState: { tempDir: string; prevAgentDir: string | undefined } = {
	tempDir: "",
	prevAgentDir: undefined,
};

beforeEach(() => {
	envState.tempDir = mkdtempSync(join(tmpdir(), "pi-bots-sci-audit-"));
	envState.prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.tempDir;
	resetRuntimeStateForTests();
	resetDispatchesForTests();
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	if (envState.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prevAgentDir;
	rmSync(envState.tempDir, { recursive: true, force: true });
});

it("validateScientificAudit passes with zero overhead for non-review bots and not_applicable", () => {
	const nonReview = validateScientificAudit(
		{ scientificVerdict: "signal_detected" },
		{ isReview: false, verdict: "pass", checksRun: [] },
	);
	expect(nonReview.issues).toEqual([]);
	expect(nonReview.fields.scientificVerdict).toBe("signal_detected");

	const na = validateScientificAudit(
		{ scientificVerdict: "not_applicable" },
		{ isReview: true, verdict: "pass", checksRun: [] },
	);
	expect(na.issues).toEqual([]);
	expect(na.fields.scientificVerdict).toBe("not_applicable");

	const omitted = validateScientificAudit({}, { isReview: true, verdict: "pass", checksRun: [] });
	expect(omitted.issues).toEqual([]);
	expect(omitted.fields).toEqual({});
});

it("rejects signal_detected + pass when nullComparison.passed is false or permutations < 20 without note", () => {
	const failedNull = validateScientificAudit(
		{
			scientificVerdict: "signal_detected",
			independentUnit: "n = 6 donors",
			testsExaminedCount: 3,
			nullComparison: { method: "label_permutation", permutations: 50, passed: false },
		},
		{ isReview: true, verdict: "pass", checksRun: [] },
	);
	expect(failedNull.issues.some((i) => i.message.includes('verdict="issue"'))).toBe(true);

	const lowPermNoNote = validateScientificAudit(
		{
			scientificVerdict: "signal_detected",
			independentUnit: "n = 6 donors",
			testsExaminedCount: 1,
			nullComparison: { method: "label_permutation", permutations: 10, passed: true },
		},
		{ isReview: true, verdict: "pass", checksRun: [] },
	);
	expect(lowPermNoNote.issues.some((i) => i.message.includes("permutations >= 20"))).toBe(true);

	const lowPermWithWaiver = validateScientificAudit(
		{
			scientificVerdict: "signal_detected",
			independentUnit: "n = 6 donors",
			testsExaminedCount: 1,
			nullComparison: {
				method: "exact_test",
				permutations: 0,
				passed: true,
				note: "Exact Fisher test on single contingency table",
			},
		},
		{ isReview: true, verdict: "pass", checksRun: [] },
	);
	expect(lowPermWithWaiver.issues).toEqual([]);
});

it("rejects no_signal_detected + pass without no_fabricated_mechanism check and missing independentUnit", () => {
	const missingCheck = validateScientificAudit(
		{
			scientificVerdict: "no_signal_detected",
			independentUnit: "n = 8 mice",
			testsExaminedCount: 4,
		},
		{ isReview: true, verdict: "pass", checksRun: [{ name: "sample_count", status: "passed" }] },
	);
	expect(missingCheck.issues.some((i) => i.message.includes("no_fabricated_mechanism"))).toBe(true);

	const missingUnit = validateScientificAudit(
		{
			scientificVerdict: "not_tested",
			testsExaminedCount: 0,
		},
		{ isReview: true, verdict: "pass", checksRun: [] },
	);
	expect(missingUnit.issues.some((i) => i.field === "independentUnit")).toBe(true);
});

function setupSignedReviewHost(sessionId: string) {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const host = createFakeHost({ cwd: envState.tempDir, sessionId });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set(sessionId, { botId: "review", isChild: true });
	host.pi.events.on(BOT_EVENTS.handoffSign, (raw: unknown) => {
		const req = raw as { payload: Record<string, unknown>; reply: (v: unknown) => void };
		const signature = sign(null, Buffer.from(JSON.stringify(req.payload), "utf8"), privateKey).toString(
			"base64",
		);
		req.reply({ signature, keyId: "test-ed25519" });
	});
	const broadcasts: Array<Record<string, unknown>> = [];
	host.pi.events.on(BOT_EVENTS.botReceipt, (raw: unknown) => {
		broadcasts.push(raw as Record<string, unknown>);
	});
	return { host, publicKey, broadcasts };
}

it("signs v2 scientific fields with Ed25519, broadcasts on botReceipt, and detects tampering", async () => {
	const { host, publicKey, broadcasts } = setupSignedReviewHost("child-review-sci");
	const reportTool = host.tools.get("bot_report");
	const res = (await reportTool?.execute(
		"c-sci-pass",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: "Verified differential expression signal",
			scientificVerdict: "signal_detected",
			independentUnit: "n = 6 donors (3 treated vs 3 control)",
			testsExaminedCount: 1,
			nullComparison: {
				method: "label_permutation",
				permutations: 20,
				passed: true,
				mdeSummary: "log2FC >= 0.8 at 80% power",
			},
			checksRun: [{ name: "null_control", status: "passed" }],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { handoffId: string; signed: boolean } };

	expect(res.details.signed).toBe(true);
	const saved = readHandoff(res.details.handoffId, envState.tempDir);
	expect(saved?.scientificVerdict).toBe("signal_detected");
	expect(saved?.independentUnit).toBe("n = 6 donors (3 treated vs 3 control)");
	expect(saved?.testsExaminedCount).toBe(1);
	expect(saved?.nullComparison?.permutations).toBe(20);
	expect(broadcasts[0]?.scientificVerdict).toBe("signal_detected");
	expect(broadcasts[0]?.independentUnit).toBe("n = 6 donors (3 treated vs 3 control)");

	if (!saved) throw new Error("Expected saved handoff");
	const sigBuf = Buffer.from(saved.signature ?? "", "base64");
	const originalPayload = Buffer.from(JSON.stringify(handoffSignaturePayload(saved)), "utf8");
	expect(verify(null, originalPayload, publicKey, sigBuf)).toBe(true);

	const tampered = { ...saved, scientificVerdict: "no_signal_detected" as const };
	const tamperedPayload = Buffer.from(JSON.stringify(handoffSignaturePayload(tampered)), "utf8");
	expect(verify(null, tamperedPayload, publicKey, sigBuf)).toBe(false);
});

it("accepts compliant no_signal_detected report and rejects non-compliant review reports", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "child-review-nosig" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("child-review-nosig", { botId: "review", isChild: true });
	const reportTool = host.tools.get("bot_report");

	await expect(
		reportTool?.execute(
			"c-bad",
			{
				outcome: "succeeded",
				verdict: "pass",
				summary: "No signal",
				scientificVerdict: "no_signal_detected",
				independentUnit: "n = 6 donors",
				testsExaminedCount: 2,
				checksRun: [],
			},
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/no_fabricated_mechanism/);

	const ok = (await reportTool?.execute(
		"c-ok",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: "No signal confirmed",
			scientificVerdict: "no_signal_detected",
			independentUnit: "n = 6 donors",
			testsExaminedCount: 2,
			checksRun: [{ name: "no_fabricated_mechanism", status: "passed" }],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { handoffId: string } };
	expect(readHandoff(ok.details.handoffId, envState.tempDir)?.scientificVerdict).toBe("no_signal_detected");
});

it("remains 100% backward compatible with v1 legacy handoff records without scientific fields", () => {
	const legacyV1 = {
		v: 1,
		id: "ho-legacy1",
		runId: "run-1",
		rootRunId: "run-1",
		botId: "review",
		isReview: true,
		bundledReview: false,
		verdict: "pass",
		summary: "Legacy review",
		evidence: [],
		findings: [],
		droppedWithoutEvidence: 0,
		candidates: [],
		reviewedFiles: [],
		signed: true,
		signature: "abc",
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const normalized = normalizeHandoffRecord(legacyV1);
	if (!normalized) throw new Error("Expected normalized v1 record");
	expect(normalized.signatureVersion).toBe(1);
	expect(handoffSignaturePayload(normalized)).toEqual({
		id: "ho-legacy1",
		runId: "run-1",
		botId: "review",
		verdict: "pass",
		reviewedFiles: [],
	});
});
