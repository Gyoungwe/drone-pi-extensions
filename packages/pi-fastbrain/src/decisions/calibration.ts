import { isCorpusEntry } from "./corpus-schema.js";
import type { CorpusEntryV1, CorpusEntryV2 } from "./corpus-store.js";
import type { DecisionPoint } from "./decision-point.js";
import {
	type DecisionQuestionId,
	type DecisionValue,
	DISPATCH_ROUTES,
	isDecisionQuestionId,
	NO_DISPATCH,
	RECALL_RERANK_MAX_CANDIDATES,
} from "./questions.js";

/** One labeled example: the input a caller would pass and the answers a good model gives. */
export interface CalibrationSample {
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, unknown>>;
	readonly expected: Readonly<Record<string, DecisionValue>>;
}

export interface CalibrationReport {
	readonly total: number;
	readonly correct: number;
	readonly accuracy: number;
	readonly minAccuracy: number;
	readonly passed: boolean;
	/** Indexes of the samples answered wrongly or by fallback. */
	readonly failed: readonly number[];
}

/** Scores count as right within this distance of the label. */
const SCORE_TOLERANCE = 0.25;

function matches(expected: DecisionValue, actual: DecisionValue): boolean {
	if (typeof expected === "number" && typeof actual === "number")
		return Math.abs(expected - actual) <= SCORE_TOLERANCE;
	return expected === actual;
}

/** Parse a fixture file's samples; unknown question ids are an error, not a skip. */
export function parseCalibrationSamples(raw: unknown): CalibrationSample[] {
	if (!Array.isArray(raw)) throw new Error("Calibration samples must be an array");
	return raw.map((item, index) => {
		const sample = item as { question?: unknown; input?: unknown; expected?: unknown };
		if (typeof sample.question !== "string" || !isDecisionQuestionId(sample.question))
			throw new Error(`Calibration sample ${index} has an unknown question`);
		if (typeof sample.input !== "object" || sample.input === null)
			throw new Error(`Calibration sample ${index} has no input`);
		if (typeof sample.expected !== "object" || sample.expected === null)
			throw new Error(`Calibration sample ${index} has no expected answers`);
		return {
			question: sample.question,
			input: sample.input as Record<string, unknown>,
			expected: sample.expected as Record<string, DecisionValue>,
		};
	});
}

function parseRerankCandidateIds(candidatesText: unknown): Record<string, string> {
	const map: Record<string, string> = {};
	if (typeof candidatesText !== "string") return map;
	for (const line of candidatesText.split("\n")) {
		const match = /^(c\d+)\[([^\]]+)\]:/.exec(line.trim());
		if (match?.[1] && match[2]) map[match[1]] = match[2].trim();
	}
	return map;
}

function deriveRecallGateExpected(
	entry: CorpusEntryV1 | CorpusEntryV2,
): Record<string, DecisionValue> | undefined {
	if (!entry.outcome) return undefined;
	const derived: Record<string, DecisionValue> = {};
	if (typeof entry.outcome.calledKnowledgeSearch === "boolean") {
		derived.needVault = entry.outcome.calledKnowledgeSearch;
	}
	if (typeof entry.outcome.calledHarnessRecall === "boolean") {
		derived.needSessionRecall = entry.outcome.calledHarnessRecall;
	}
	if (typeof entry.outcome.calledTemporalRecall === "boolean") {
		derived.needTemporal = entry.outcome.calledTemporalRecall;
	}
	return Object.keys(derived).length > 0 ? derived : undefined;
}

function isValidRerankSlot(slot: string): boolean {
	const match = /^c(\d+)$/.exec(slot);
	if (!match?.[1]) return false;
	const idx = Number(match[1]);
	return Number.isInteger(idx) && idx >= 0 && idx < RECALL_RERANK_MAX_CANDIDATES;
}

function deriveRecallRerankExpected(
	entry: CorpusEntryV1 | CorpusEntryV2,
): Record<string, DecisionValue> | undefined {
	if (!entry.outcome || !Array.isArray(entry.outcome.citedCandidates)) return undefined;
	const parsedIds = parseRerankCandidateIds(entry.input.candidates);
	const slotMap = entry.outcome.candidateSlots ?? {};
	const slots = [...new Set([...Object.keys(slotMap), ...Object.keys(parsedIds)])].filter(isValidRerankSlot);
	if (slots.length === 0) return undefined;
	const cited = new Set(
		entry.outcome.citedCandidates
			.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			.map((item) => item.trim().toLowerCase()),
	);
	const derived: Record<string, DecisionValue> = {};
	for (const slot of slots) {
		const aliases = [slotMap[slot], parsedIds[slot]]
			.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			.map((v) => v.trim().toLowerCase());
		derived[slot] = aliases.some((alias) => cited.has(alias));
	}
	return Object.keys(derived).length > 0 ? derived : undefined;
}

function deriveMemoryWriteExpected(
	entry: CorpusEntryV1 | CorpusEntryV2,
): Record<string, DecisionValue> | undefined {
	const action = entry.outcome?.userAction;
	if (!action) return undefined;
	const wm = entry.jev?.verdicts?.worthMemory?.[0];
	const worthMemory = wm === true;
	if (action === "accepted") {
		if (worthMemory) return { worthMemory: true };
		if (entry.jev?.source === "model" && typeof wm === "boolean") {
			return { worthMemory: false };
		}
		return undefined;
	}
	if (action === "edited") {
		return worthMemory ? { worthMemory: true } : undefined;
	}
	if (action === "rejected") {
		return worthMemory ? { worthMemory: false } : undefined;
	}
	if (action === "dismissed" || action === "ignored") {
		return { worthMemory: false };
	}
	return undefined;
}

function isValidDispatchRoute(route: unknown): route is string {
	return typeof route === "string" && (route === NO_DISPATCH || Object.hasOwn(DISPATCH_ROUTES, route));
}

function deriveBotDispatchExpected(
	entry: CorpusEntryV1 | CorpusEntryV2,
): Record<string, DecisionValue> | undefined {
	const action = entry.outcome?.userAction;
	if (!action) return undefined;
	const rawRoute = entry.jev?.verdicts?.route?.[0];
	if (action === "accepted") {
		return isValidDispatchRoute(rawRoute) ? { route: rawRoute } : undefined;
	}
	if (action === "overridden") {
		const target = typeof entry.outcome?.targetRoute === "string" ? entry.outcome.targetRoute.trim() : "";
		return target && isValidDispatchRoute(target) ? { route: target } : undefined;
	}
	if (action === "rejected") {
		return rawRoute === NO_DISPATCH ? undefined : { route: NO_DISPATCH };
	}
	if (action === "dismissed" || action === "ignored") {
		return { route: NO_DISPATCH };
	}
	return undefined;
}

function deriveExpectedFromCorpus(
	entry: CorpusEntryV1 | CorpusEntryV2,
): Record<string, DecisionValue> | undefined {
	if (entry.outcome?.expected && Object.keys(entry.outcome.expected).length > 0) {
		return { ...entry.outcome.expected };
	}
	if (entry.teacher?.expected && Object.keys(entry.teacher.expected).length > 0) {
		return { ...entry.teacher.expected };
	}
	switch (entry.question) {
		case "recall-gate.v1":
			return deriveRecallGateExpected(entry);
		case "recall-rerank.v1":
			return deriveRecallRerankExpected(entry);
		case "memory-write-gate.v1":
			return deriveMemoryWriteExpected(entry);
		case "bot-dispatch.v1":
			return deriveBotDispatchExpected(entry);
		default:
			return undefined;
	}
}

function hasHashedInput(input: Readonly<Record<string, unknown>>): boolean {
	return Object.values(input).some((value) => typeof value === "string" && /^[a-f\d]{64}$/iu.test(value));
}

/**
 * Parses either a JSON array of `CalibrationSample` or a `v: 1` decision corpus JSONL file.
 * Unlabeled corpus lines (without teacher or outcome labels) are skipped; unknown questions throw.
 */
export function parseCalibrationFile(rawText: string): CalibrationSample[] {
	const trimmed = rawText.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("[")) {
		return parseCalibrationSamples(JSON.parse(trimmed));
	}
	const samples: CalibrationSample[] = [];
	const lines = trimmed.split("\n");
	for (const [index, line] of lines.entries()) {
		const text = line.trim();
		if (!text) continue;
		const parsed = JSON.parse(text) as Record<string, unknown>;
		if (parsed.v === 1 || parsed.v === 2) {
			if (typeof parsed.question !== "string" || !isDecisionQuestionId(parsed.question)) {
				throw new Error(`Corpus line ${index} has an unknown question`);
			}
			if (typeof parsed.input !== "object" || parsed.input === null) {
				throw new Error(`Corpus line ${index} has no input`);
			}
			if (parsed.v === 2 && hasHashedInput(parsed.input as Record<string, unknown>)) continue;
			if (!isCorpusEntry(parsed)) throw new Error("Invalid calibration corpus entry");
			const expected = deriveExpectedFromCorpus(parsed);
			if (!expected) continue;
			samples.push({
				question: parsed.question,
				input: parsed.input as Record<string, unknown>,
				expected,
			});
			continue;
		}
		samples.push(...parseCalibrationSamples([parsed]));
	}
	return samples;
}

/**
 * Calibration gate: asks every sample through the decision point (so egress rules apply) and
 * fails below `minAccuracy`. A fallback answer counts as wrong.
 */
export async function runCalibration(
	point: Pick<DecisionPoint, "decide">,
	samples: readonly CalibrationSample[],
	minAccuracy: number,
): Promise<CalibrationReport> {
	const failed: number[] = [];
	for (const [index, sample] of samples.entries()) {
		const decision = await point.decide({ question: sample.question, input: sample.input });
		const right =
			decision.source === "model" &&
			Object.entries(sample.expected).every(([id, value]) => {
				const answer = decision.verdicts[id];
				return answer !== undefined && matches(value, answer.value);
			});
		if (!right) failed.push(index);
	}
	const total = samples.length;
	const correct = total - failed.length;
	const accuracy = total ? correct / total : 0;
	return { total, correct, accuracy, minAccuracy, passed: total > 0 && accuracy >= minAccuracy, failed };
}

export interface CalibrationComparison {
	readonly baselineTotal: number;
	readonly candidateTotal: number;
	readonly comparedTotal: number;
	readonly regressions: readonly number[];
	readonly fixes: readonly number[];
	readonly unchangedPassCount: number;
	readonly unchangedFailCount: number;
	readonly passedZeroRegressionGate: boolean;
}

const MAX_ENUMERATED_DROPPED = 1024;
const isUnitFloat = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function parseReportState(report: CalibrationReport) {
	const invalid = { valid: false, total: 0, failed: new Set<number>() };
	if (!report || typeof report !== "object") return invalid;
	const total = Number.isSafeInteger(report.total) && report.total >= 0 ? report.total : -1;
	if (total < 0 || !Array.isArray(report.failed)) return invalid;
	const failed = new Set<number>();
	for (const item of report.failed) {
		if (!Number.isSafeInteger(item) || item < 0 || item >= total || failed.has(item))
			return { valid: false, total, failed };
		failed.add(item);
	}
	const expectedAcc = total > 0 ? (total - failed.size) / total : 0;
	const valid =
		Number.isSafeInteger(report.correct) &&
		report.correct === total - failed.size &&
		isUnitFloat(report.accuracy) &&
		Math.abs(report.accuracy - expectedAcc) <= 1e-6 &&
		isUnitFloat(report.minAccuracy) &&
		report.passed === (total > 0 && report.accuracy >= report.minAccuracy);
	return { valid, total, failed };
}

/** Pure zero-regression comparison between baseline and candidate reports (fail-closed). */
export function compareCalibrationReports(
	baseline: CalibrationReport,
	candidate: CalibrationReport,
): CalibrationComparison {
	const base = parseReportState(baseline);
	const cand = parseReportState(candidate);
	const comparedTotal = Math.min(base.total, cand.total);
	if (!base.valid || !cand.valid) {
		return {
			baselineTotal: base.total,
			candidateTotal: cand.total,
			comparedTotal,
			regressions: [],
			fixes: [],
			unchangedPassCount: 0,
			unchangedFailCount: 0,
			passedZeroRegressionGate: false,
		};
	}
	const regressions: number[] = [];
	const fixes: number[] = [];
	let commonUnchangedFails = 0;
	let droppedFails = 0;
	for (const idx of cand.failed) {
		if (idx < comparedTotal && !base.failed.has(idx)) regressions.push(idx);
	}
	for (const idx of base.failed) {
		if (idx >= comparedTotal) droppedFails += 1;
		else if (!cand.failed.has(idx)) fixes.push(idx);
		else commonUnchangedFails += 1;
	}
	const unchangedPassCount = comparedTotal - regressions.length - fixes.length - commonUnchangedFails;
	for (let i = comparedTotal, n = 0; i < base.total && n < MAX_ENUMERATED_DROPPED; i += 1) {
		if (!base.failed.has(i)) {
			regressions.push(i);
			n += 1;
		}
	}
	regressions.sort((a, b) => a - b);
	fixes.sort((a, b) => a - b);
	return {
		baselineTotal: base.total,
		candidateTotal: cand.total,
		comparedTotal,
		regressions,
		fixes,
		unchangedPassCount,
		unchangedFailCount: commonUnchangedFails + droppedFails,
		passedZeroRegressionGate:
			base.total > 0 && cand.total >= base.total && regressions.length === 0 && fixes.length >= 1,
	};
}
