import type { DecisionFallbackReason } from "../contracts.js";
import {
	type CorpusEngine,
	type CorpusErrorKind,
	safeConfidence,
	safeConfidences,
	safeDomain,
	safeEngine,
	safeErrorKind,
	safeLatency,
	safeReason,
} from "./corpus-metadata.js";
import {
	doubleScrubText,
	hashCorpusText,
	sanitizeOutcome,
	sanitizeTeacher,
	TEACHER_RATIONALE_MAX_CHARS,
} from "./corpus-text.js";
import type { DecisionQuestionId, DecisionValue } from "./questions.js";
import { DECISION_QUESTIONS, isDecisionQuestionId } from "./questions.js";

export type CorpusLicenseTier = "user-outcome" | "open-weights" | "closed-api";
export type TeacherTrigger = "gray-zone" | "shadow-10pct";
export type { CorpusEngine, CorpusErrorKind } from "./corpus-metadata.js";
export { TEACHER_RATIONALE_MAX_CHARS };

export interface CorpusTeacherJudgment {
	readonly model: string;
	readonly trigger: TeacherTrigger;
	readonly licenseTier: CorpusLicenseTier;
	readonly expected: Readonly<Record<string, DecisionValue>>;
	readonly rationale: string;
}

export interface CorpusOutcome {
	readonly licenseTier: "user-outcome";
	readonly calledKnowledgeSearch?: boolean;
	readonly calledHarnessRecall?: boolean;
	readonly calledTemporalRecall?: boolean;
	readonly citedCandidates?: readonly string[];
	readonly candidateSlots?: Readonly<Record<string, string>>;
	readonly userAction?: "accepted" | "edited" | "rejected" | "overridden" | "ignored" | "dismissed" | null;
	readonly targetRoute?: string;
	readonly expected?: Readonly<Record<string, DecisionValue>>;
}

interface CorpusEntryBase {
	readonly traceId: string;
	readonly t: string;
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, string | boolean>>;
	readonly jev: {
		readonly model: string;
		readonly engine?: CorpusEngine;
		readonly source: "model" | "fallback";
		readonly reason?: DecisionFallbackReason;
		readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	};
	readonly rawMinConfidence?: number;
	readonly rawConfidences?: Readonly<Record<string, number>>;
	readonly latencyMs?: number;
	readonly errorKind?: CorpusErrorKind;
	readonly domain?: string | readonly string[];
	readonly teacher: CorpusTeacherJudgment | null;
	readonly outcome: CorpusOutcome | null;
}

/** Input type retained for producers still emitting v1 rows. New storage writes use v2. */
export interface CorpusEntryV1 extends CorpusEntryBase {
	readonly v: 1;
}

export interface CorpusEntryV2 extends CorpusEntryBase {
	readonly v: 2;
	readonly domain?: readonly string[];
}

export type CorpusEntry = CorpusEntryV1 | CorpusEntryV2;
export { doubleScrubText };

function sanitizeCorpusInput(
	question: DecisionQuestionId,
	input: Readonly<Record<string, unknown>>,
): Record<string, string | boolean> {
	const spec = DECISION_QUESTIONS[question];
	const clean: Record<string, string | boolean> = {};
	for (const [field, value] of Object.entries(input)) {
		const limit = Object.hasOwn(spec.egress, field) ? spec.egress[field] : undefined;
		if (limit === undefined) continue;
		if (typeof value === "boolean") clean[field] = value;
		else if (typeof value === "string") {
			clean[field] =
				field === "hasVault" && /^(?:true|false)$/u.test(value) ? value : hashCorpusText(value, limit);
		}
	}
	return clean;
}

function isDecisionEnum(question: DecisionQuestionId, key: string, value: string): boolean {
	const criteria = DECISION_QUESTIONS[question].questions[key]?.criteria;
	if (Array.isArray(criteria)) return criteria.includes(value);
	return Boolean(criteria && typeof criteria === "object" && Object.hasOwn(criteria, value));
}

function sanitizeDecisionValues(
	question: DecisionQuestionId,
	values: Readonly<Record<string, DecisionValue>>,
): Record<string, DecisionValue> {
	const known = DECISION_QUESTIONS[question].questions;
	return Object.fromEntries(
		Object.entries(values)
			.filter(([key]) => Object.hasOwn(known, key))
			.map(([key, value]) => [
				key,
				typeof value === "string" && !isDecisionEnum(question, key, value)
					? hashCorpusText(value, 120)
					: value,
			]),
	);
}

export function sanitizeCorpusEntry(entry: CorpusEntry): CorpusEntryV2 {
	const rawConfidences = safeConfidences(entry.rawConfidences);
	const rawMinConfidence = safeConfidence(entry.rawMinConfidence);
	const latencyMs = safeLatency(entry.latencyMs);
	const domain = safeDomain(entry.domain);
	const errorKind = safeErrorKind(entry.errorKind);
	const reason = safeReason(entry.jev.reason);
	const knownVerdicts = DECISION_QUESTIONS[entry.question].questions;
	const verdicts = Object.fromEntries(
		Object.entries(entry.jev.verdicts)
			.filter(([key]) => Object.hasOwn(knownVerdicts, key))
			.map(([key, [value, confidence]]) => [
				key,
				[
					typeof value === "string" && !isDecisionEnum(entry.question, key, value)
						? hashCorpusText(value, 120)
						: value,
					safeConfidence(confidence) ?? null,
				] as const,
			]),
	);
	const teacher = sanitizeTeacher(entry.teacher);
	const outcome = sanitizeOutcome(entry.outcome);
	return {
		v: 2,
		traceId: doubleScrubText(entry.traceId, 80),
		t: doubleScrubText(entry.t, 40),
		question: entry.question,
		input: sanitizeCorpusInput(entry.question, entry.input),
		jev: {
			model: doubleScrubText(entry.jev.model, 120),
			...(safeEngine(entry.jev.engine) ? { engine: safeEngine(entry.jev.engine) } : {}),
			source: entry.jev.source,
			...(reason ? { reason } : {}),
			verdicts,
		},
		...(rawMinConfidence !== undefined ? { rawMinConfidence } : {}),
		...(rawConfidences ? { rawConfidences } : {}),
		...(latencyMs !== undefined ? { latencyMs } : {}),
		...(errorKind ? { errorKind } : {}),
		...(domain ? { domain } : {}),
		teacher: teacher
			? { ...teacher, expected: sanitizeDecisionValues(entry.question, teacher.expected) }
			: null,
		outcome: outcome
			? {
					...outcome,
					...(outcome.expected ? { expected: sanitizeDecisionValues(entry.question, outcome.expected) } : {}),
				}
			: null,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isDecisionValue(value: unknown): value is DecisionValue {
	return (
		typeof value === "boolean" ||
		typeof value === "string" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

function isCorpusVerdicts(value: Record<string, unknown>): boolean {
	return Object.values(value).every(
		(verdict) =>
			Array.isArray(verdict) &&
			verdict.length === 2 &&
			isDecisionValue(verdict[0]) &&
			(verdict[1] === null || (typeof verdict[1] === "number" && Number.isFinite(verdict[1]))),
	);
}

export function isCorpusEntry(value: unknown): value is CorpusEntry {
	if (!isRecord(value) || (value.v !== 1 && value.v !== 2)) return false;
	if (typeof value.traceId !== "string" || typeof value.t !== "string") return false;
	if (typeof value.question !== "string" || !isDecisionQuestionId(value.question)) return false;
	if (!isRecord(value.input) || !isRecord(value.jev)) return false;
	if (typeof value.jev.model !== "string") return false;
	if (value.jev.source !== "model" && value.jev.source !== "fallback") return false;
	if (!isRecord(value.jev.verdicts) || !isCorpusVerdicts(value.jev.verdicts)) return false;
	return (
		(value.teacher === null || isRecord(value.teacher)) && (value.outcome === null || isRecord(value.outcome))
	);
}

function normalizeParsedEntry(value: unknown): CorpusEntry | undefined {
	if (!isCorpusEntry(value)) return undefined;
	const {
		domain: rawDomain,
		rawMinConfidence: rawMinimum,
		rawConfidences: rawValues,
		latencyMs: rawLatency,
		errorKind: rawErrorKind,
		jev: { engine: rawEngine, ...jev },
		...base
	} = value;
	const domain = safeDomain(rawDomain);
	const rawMinConfidence = safeConfidence(rawMinimum);
	const rawConfidences = safeConfidences(rawValues);
	const latencyMs = safeLatency(rawLatency);
	const errorKind = safeErrorKind(rawErrorKind);
	const engine = safeEngine(rawEngine);
	const reason = safeReason(jev.reason);
	return {
		...base,
		jev: { ...jev, ...(engine ? { engine } : {}), ...(reason ? { reason } : {}) },
		...(domain ? { domain } : {}),
		...(rawMinConfidence !== undefined ? { rawMinConfidence } : {}),
		...(rawConfidences ? { rawConfidences } : {}),
		...(latencyMs !== undefined ? { latencyMs } : {}),
		...(errorKind ? { errorKind } : {}),
	};
}

export function parseCorpusJsonl(raw: string): CorpusEntry[] {
	const entries: CorpusEntry[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const decoded: unknown = JSON.parse(trimmed);
			const parsed = normalizeParsedEntry(decoded);
			if (parsed) entries.push(parsed);
		} catch {
			// Skip malformed trailing/corrupt line rather than losing the whole corpus file.
		}
	}
	return entries;
}
