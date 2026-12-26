import type { TrustTier } from "./types-envelope.js";
import {
	hasOwnDangerousKey,
	isRecord,
	type ValidHandoffBase,
	validHandoffBase,
	validHandoffOptionalFields,
} from "./types-receipt-validate.js";

export type HandoffOutcome = "succeeded" | "blocked" | "failed" | "cancelled" | "stopped_without_report";

export type HandoffReportSource = "child" | "system";

export interface HandoffArtifact {
	path: string;
	kind?: string;
	summary?: string;
}

export interface HandoffCheck {
	name: string;
	status: "passed" | "failed" | "skipped";
	summary?: string;
}

export interface HandoffReceiptFields {
	outcome?: HandoffOutcome;
	reportSource?: HandoffReportSource;
	artifacts?: HandoffArtifact[];
	checksRun?: HandoffCheck[];
	reportPath?: string;
	openQuestions?: string[];
	blockingReason?: string;
	nextAction?: string;
	tokenUsage?: number;
	elapsedMs?: number;
	stepCount?: number;
	sessionId?: string;
	dispatchId?: string;
	attemptId?: string;
	generation?: number;
	trustTier?: TrustTier;
	tainted?: boolean;
	taintSources?: readonly string[];
	lastOutput?: string;
}

export type HandoffVerdict = "pass" | "issue" | "blocked";

export type ScientificVerdict = "signal_detected" | "no_signal_detected" | "not_tested" | "not_applicable";

export interface NullComparisonAudit {
	readonly method: string;
	readonly permutations: number;
	readonly passed: boolean;
	readonly mdeSummary?: string;
	readonly note?: string;
}

export interface ScientificAuditFields {
	scientificVerdict?: ScientificVerdict;
	independentUnit?: string;
	nullComparison?: NullComparisonAudit;
	testsExaminedCount?: number;
}

export function pickScientificAuditFields(source: ScientificAuditFields): ScientificAuditFields {
	return {
		...(source.scientificVerdict !== undefined ? { scientificVerdict: source.scientificVerdict } : {}),
		...(source.independentUnit !== undefined ? { independentUnit: source.independentUnit } : {}),
		...(source.nullComparison !== undefined ? { nullComparison: source.nullComparison } : {}),
		...(source.testsExaminedCount !== undefined ? { testsExaminedCount: source.testsExaminedCount } : {}),
	};
}

export interface EvidencePointer {
	path: string;
	lineStart?: number;
	lineEnd?: number;
	quote?: string;
	note?: string;
}

export interface HandoffFinding {
	message: string;
	severity?: string;
	evidence: EvidencePointer[];
}

export type CandidateStatus = "pending" | "adopted" | "rejected";

export interface HandoffCandidate {
	id: string;
	kind: string;
	title: string;
	summary: string;
	payload?: Record<string, unknown>;
	evidence?: EvidencePointer[];
	status: CandidateStatus;
	decisionNote?: string;
}

export interface ReviewedFileDigest {
	path: string;
	sha256: string;
}

export type HandoffStepStatus = "done" | "skipped" | "blocked";

export interface HandoffStep {
	n: number;
	status: HandoffStepStatus;
	note?: string;
}

export interface HandoffStepsSummary {
	reported: number;
	done: number;
	skipped: number;
	blocked: number;
	expected?: number;
	missingSteps?: number[];
	incomplete: boolean;
	incompleteReason?: string;
}

export interface HandoffRecordBase extends HandoffReceiptFields, ScientificAuditFields {
	id: string;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	botId: string;
	itemId?: string;
	isReview: boolean;
	bundledReview: boolean;
	verdict: HandoffVerdict;
	summary: string;
	evidence: EvidencePointer[];
	findings: HandoffFinding[];
	droppedWithoutEvidence: number;
	candidates: HandoffCandidate[];
	reviewedFiles: ReviewedFileDigest[];
	steps?: HandoffStep[];
	stepsSummary?: HandoffStepsSummary;
	signed: boolean;
	signature?: string;
	signatureKeyId?: string;
	createdAt: string;
}

export interface HandoffRecordV1 extends HandoffRecordBase {
	v: 1;
}

export interface HandoffRecord extends HandoffRecordBase {
	v: 2;
	outcome: HandoffOutcome;
	signatureVersion?: 1;
}

export type HandoffRecordInput = HandoffRecord | HandoffRecordV1;

const OUTCOMES = new Set<HandoffOutcome>([
	"succeeded",
	"blocked",
	"failed",
	"cancelled",
	"stopped_without_report",
]);
const SYSTEM_OUTCOMES = new Set<HandoffOutcome>(["failed", "cancelled", "stopped_without_report"]);

function hasFileEvidence(record: Record<string, unknown>): boolean {
	if ((record.evidence as unknown[]).length > 0 || (record.reviewedFiles as unknown[]).length > 0)
		return true;
	const findings = record.findings as unknown[];
	if (findings.some((entry) => isRecord(entry) && Array.isArray(entry.evidence) && entry.evidence.length > 0))
		return true;
	const candidates = record.candidates as unknown[];
	return candidates.some(
		(entry) => isRecord(entry) && Array.isArray(entry.evidence) && entry.evidence.length > 0,
	);
}

/** Reads v1 receipts without changing their signature version and fills lifecycle defaults. */
export function normalizeHandoffRecord(value: unknown): HandoffRecord | undefined {
	if (hasOwnDangerousKey(value) || !isRecord(value) || !validHandoffBase(value)) return undefined;
	if (!validHandoffOptionalFields(value)) return undefined;
	if (value.v === 1) return normalizeLegacyHandoffRecord(value);
	if (value.signatureVersion !== undefined) return undefined;
	const outcome = value.outcome;
	if (typeof outcome !== "string" || !OUTCOMES.has(outcome as HandoffOutcome)) return undefined;
	if (
		value.reportSource === "system" &&
		(!SYSTEM_OUTCOMES.has(outcome as HandoffOutcome) || value.verdict === "pass" || hasFileEvidence(value))
	) {
		return undefined;
	}
	return {
		...value,
		v: 2,
		outcome: outcome as HandoffOutcome,
		reportSource: value.reportSource === "system" ? "system" : "child",
		artifacts: Array.isArray(value.artifacts) ? (value.artifacts as HandoffArtifact[]) : [],
		checksRun: Array.isArray(value.checksRun) ? (value.checksRun as HandoffCheck[]) : [],
		openQuestions: Array.isArray(value.openQuestions) ? (value.openQuestions as string[]) : [],
	} as HandoffRecord;
}

const defaultIfUndefined = <T>(value: unknown, fallback: T): unknown =>
	value === undefined ? fallback : value;

/**
 * Lenient read-only normalizer for persisted legacy/minimal handoff receipts on disk.
 * Safely fills missing optional fields while rejecting missing core fields (`id`/`summary`) or invalid types.
 */
export function normalizeLedgerHandoffRecord(value: unknown): HandoffRecord | undefined {
	if (hasOwnDangerousKey(value) || !isRecord(value)) return undefined;
	if (typeof value.id !== "string" || !value.id.trim() || typeof value.summary !== "string") {
		return undefined;
	}
	const strict = normalizeHandoffRecord(value);
	if (strict) return strict;
	const runId = defaultIfUndefined(value.runId, "");
	const verdict = defaultIfUndefined(
		value.verdict,
		value.outcome === "blocked"
			? "blocked"
			: value.outcome === "failed" ||
					value.outcome === "cancelled" ||
					value.outcome === "stopped_without_report"
				? "issue"
				: "pass",
	);
	return normalizeHandoffRecord({
		...value,
		v: defaultIfUndefined(value.v, 2),
		runId,
		rootRunId: defaultIfUndefined(value.rootRunId, runId),
		botId: defaultIfUndefined(value.botId, ""),
		isReview: defaultIfUndefined(value.isReview, false),
		bundledReview: defaultIfUndefined(value.bundledReview, false),
		verdict,
		outcome: defaultIfUndefined(value.outcome, verdict === "blocked" ? "blocked" : "succeeded"),
		evidence: defaultIfUndefined(value.evidence, []),
		findings: defaultIfUndefined(value.findings, []),
		droppedWithoutEvidence: defaultIfUndefined(value.droppedWithoutEvidence, 0),
		candidates: defaultIfUndefined(value.candidates, []),
		reviewedFiles: defaultIfUndefined(value.reviewedFiles, []),
		signed: defaultIfUndefined(value.signed, false),
		createdAt: defaultIfUndefined(value.createdAt, ""),
	});
}

function normalizeLegacyHandoffRecord(value: ValidHandoffBase): HandoffRecord {
	if (value.v !== 1) throw new Error("Expected v1 handoff record");
	const {
		outcome: _outcome,
		reportSource: _reportSource,
		artifacts: _artifacts,
		checksRun: _checksRun,
		reportPath: _reportPath,
		openQuestions: _openQuestions,
		blockingReason: _blockingReason,
		nextAction: _nextAction,
		tokenUsage: _tokenUsage,
		elapsedMs: _elapsedMs,
		stepCount: _stepCount,
		sessionId: _sessionId,
		dispatchId: _dispatchId,
		attemptId: _attemptId,
		generation: _generation,
		trustTier: _trustTier,
		tainted: _tainted,
		taintSources: _taintSources,
		lastOutput: _lastOutput,
		signatureVersion: _signatureVersion,
		...legacy
	} = value;
	return {
		...legacy,
		v: 2,
		signatureVersion: 1,
		outcome: value.verdict === "blocked" ? "blocked" : "succeeded",
		reportSource: "child",
		artifacts: [],
		checksRun: [],
		openQuestions: [],
	};
}

export function serializeHandoffRecord(record: HandoffRecord): HandoffRecordInput {
	if (record.signatureVersion !== 1) return record;
	const {
		outcome: _outcome,
		reportSource: _reportSource,
		artifacts: _artifacts,
		checksRun: _checksRun,
		reportPath: _reportPath,
		openQuestions: _openQuestions,
		blockingReason: _blockingReason,
		nextAction: _nextAction,
		tokenUsage: _tokenUsage,
		elapsedMs: _elapsedMs,
		stepCount: _stepCount,
		sessionId: _sessionId,
		dispatchId: _dispatchId,
		attemptId: _attemptId,
		generation: _generation,
		trustTier: _trustTier,
		tainted: _tainted,
		taintSources: _taintSources,
		lastOutput: _lastOutput,
		signatureVersion: _signatureVersion,
		...legacy
	} = record;
	return { ...legacy, v: 1 };
}

/** Canonical signing payload; v1 keeps its historical signed fields. */
export function handoffSignaturePayload(record: HandoffRecord): Record<string, unknown> {
	if (record.signatureVersion === 1) {
		return {
			id: record.id,
			runId: record.runId,
			botId: record.botId,
			verdict: record.verdict,
			reviewedFiles: record.reviewedFiles,
		};
	}
	const { signed: _signed, signature: _signature, signatureKeyId: _keyId, ...payload } = record;
	return payload;
}
