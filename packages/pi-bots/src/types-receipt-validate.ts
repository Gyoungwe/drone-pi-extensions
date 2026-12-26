import type { HandoffRecordBase } from "./types-receipt.js";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function hasOwnDangerousKey(value: unknown, seen = new Set<unknown>()): boolean {
	if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return false;
	if (seen.has(value)) return false;
	seen.add(value);
	if (Array.isArray(value)) return value.some((item) => hasOwnDangerousKey(item, seen));
	for (const key of Object.getOwnPropertyNames(value)) {
		if (DANGEROUS_KEYS.has(key)) return true;
		if (hasOwnDangerousKey((value as Record<string, unknown>)[key], seen)) return true;
	}
	return false;
}

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isNonNegNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isOptStr = (v: unknown): boolean => v === undefined || typeof v === "string";

function isValidEvidencePointer(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		typeof value.path === "string" &&
		(value.lineStart === undefined || isNonNegInt(value.lineStart)) &&
		(value.lineEnd === undefined || isNonNegInt(value.lineEnd)) &&
		isOptStr(value.quote) &&
		isOptStr(value.note)
	);
}

function isValidFinding(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		typeof value.message === "string" &&
		isOptStr(value.severity) &&
		Array.isArray(value.evidence) &&
		value.evidence.every(isValidEvidencePointer)
	);
}

function isValidReviewedFile(value: unknown): boolean {
	return isRecord(value) && typeof value.path === "string" && typeof value.sha256 === "string";
}

function isValidCandidate(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		typeof value.kind === "string" &&
		typeof value.title === "string" &&
		typeof value.summary === "string" &&
		(value.payload === undefined || isRecord(value.payload)) &&
		(value.evidence === undefined ||
			(Array.isArray(value.evidence) && value.evidence.every(isValidEvidencePointer))) &&
		(value.status === "pending" || value.status === "adopted" || value.status === "rejected") &&
		isOptStr(value.decisionNote)
	);
}

function isValidStep(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		isNonNegInt(value.n) &&
		(value.status === "done" || value.status === "skipped" || value.status === "blocked") &&
		isOptStr(value.note)
	);
}

function isValidStepsSummary(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		isNonNegInt(value.reported) &&
		isNonNegInt(value.done) &&
		isNonNegInt(value.skipped) &&
		isNonNegInt(value.blocked) &&
		(value.expected === undefined || isNonNegInt(value.expected)) &&
		(value.missingSteps === undefined ||
			(Array.isArray(value.missingSteps) && value.missingSteps.every(isNonNegInt))) &&
		typeof value.incomplete === "boolean" &&
		isOptStr(value.incompleteReason)
	);
}

export type ValidHandoffBase = Record<string, unknown> & HandoffRecordBase & { v: 1 | 2 };

export function validHandoffBase(record: Record<string, unknown>): record is ValidHandoffBase {
	return (
		(record.v === 1 || record.v === 2) &&
		typeof record.id === "string" &&
		typeof record.runId === "string" &&
		typeof record.rootRunId === "string" &&
		isOptStr(record.parentRunId) &&
		typeof record.botId === "string" &&
		isOptStr(record.itemId) &&
		typeof record.isReview === "boolean" &&
		typeof record.bundledReview === "boolean" &&
		(record.verdict === "pass" || record.verdict === "issue" || record.verdict === "blocked") &&
		typeof record.summary === "string" &&
		Array.isArray(record.evidence) &&
		record.evidence.every(isValidEvidencePointer) &&
		Array.isArray(record.findings) &&
		record.findings.every(isValidFinding) &&
		isNonNegInt(record.droppedWithoutEvidence) &&
		Array.isArray(record.candidates) &&
		record.candidates.every(isValidCandidate) &&
		Array.isArray(record.reviewedFiles) &&
		record.reviewedFiles.every(isValidReviewedFile) &&
		(record.steps === undefined || (Array.isArray(record.steps) && record.steps.every(isValidStep))) &&
		(record.stepsSummary === undefined || isValidStepsSummary(record.stepsSummary)) &&
		typeof record.signed === "boolean" &&
		isOptStr(record.signature) &&
		isOptStr(record.signatureKeyId) &&
		typeof record.createdAt === "string"
	);
}

const OPT_STR_KEYS = [
	"reportPath",
	"blockingReason",
	"nextAction",
	"sessionId",
	"dispatchId",
	"attemptId",
	"lastOutput",
] as const;
const OPT_NUM_KEYS = ["tokenUsage", "elapsedMs", "stepCount"] as const;
const SCIENTIFIC_VERDICTS = new Set([
	"signal_detected",
	"no_signal_detected",
	"not_tested",
	"not_applicable",
]);

function isValidNullComparison(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		typeof value.method === "string" &&
		value.method.trim().length > 0 &&
		isNonNegInt(value.permutations) &&
		typeof value.passed === "boolean" &&
		isOptStr(value.mdeSummary) &&
		isOptStr(value.note)
	);
}

function validScientificOptionalFields(record: Record<string, unknown>): boolean {
	if (
		record.scientificVerdict !== undefined &&
		(typeof record.scientificVerdict !== "string" || !SCIENTIFIC_VERDICTS.has(record.scientificVerdict))
	) {
		return false;
	}
	if (
		record.independentUnit !== undefined &&
		(typeof record.independentUnit !== "string" || record.independentUnit.trim().length === 0)
	) {
		return false;
	}
	if (record.testsExaminedCount !== undefined && !isNonNegInt(record.testsExaminedCount)) {
		return false;
	}
	if (record.nullComparison !== undefined && !isValidNullComparison(record.nullComparison)) {
		return false;
	}
	return true;
}

export function validHandoffOptionalFields(record: Record<string, unknown>): boolean {
	if (
		record.reportSource !== undefined &&
		record.reportSource !== "child" &&
		record.reportSource !== "system"
	)
		return false;
	if (
		record.artifacts !== undefined &&
		(!Array.isArray(record.artifacts) ||
			!record.artifacts.every(
				(i) => isRecord(i) && typeof i.path === "string" && isOptStr(i.kind) && isOptStr(i.summary),
			))
	)
		return false;
	if (
		record.checksRun !== undefined &&
		(!Array.isArray(record.checksRun) ||
			!record.checksRun.every(
				(i) =>
					isRecord(i) &&
					typeof i.name === "string" &&
					(i.status === "passed" || i.status === "failed" || i.status === "skipped") &&
					isOptStr(i.summary),
			))
	)
		return false;
	if (
		record.openQuestions !== undefined &&
		(!Array.isArray(record.openQuestions) || !record.openQuestions.every((i) => typeof i === "string"))
	)
		return false;
	if (
		record.taintSources !== undefined &&
		(!Array.isArray(record.taintSources) || !record.taintSources.every((i) => typeof i === "string"))
	)
		return false;
	if (record.tainted !== undefined && typeof record.tainted !== "boolean") return false;
	if (record.generation !== undefined && !isNonNegInt(record.generation)) return false;
	for (const key of OPT_STR_KEYS) if (!isOptStr(record[key])) return false;
	for (const key of OPT_NUM_KEYS) if (record[key] !== undefined && !isNonNegNum(record[key])) return false;
	if (!validScientificOptionalFields(record)) return false;
	return (
		record.trustTier === undefined ||
		record.trustTier === "internal" ||
		record.trustTier === "curated_api" ||
		record.trustTier === "untrusted"
	);
}
