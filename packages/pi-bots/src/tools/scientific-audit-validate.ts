import type {
	HandoffCheck,
	HandoffVerdict,
	NullComparisonAudit,
	ScientificAuditFields,
	ScientificVerdict,
} from "../types.js";
import type { ReportValidationIssue } from "./bot-comm-parse.js";

const VALID_VERDICTS = new Set<ScientificVerdict>([
	"signal_detected",
	"no_signal_detected",
	"not_tested",
	"not_applicable",
]);
const MIN_NULL_PERMUTATIONS = 20;

export interface ScientificAuditContext {
	readonly isReview: boolean;
	readonly verdict: HandoffVerdict;
	readonly checksRun: readonly HandoffCheck[];
}

export interface ScientificAuditValidationResult {
	readonly fields: ScientificAuditFields;
	readonly issues: ReportValidationIssue[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v && typeof v === "object" && !Array.isArray(v));
const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function parseNullComparison(raw: unknown, issues: ReportValidationIssue[]): NullComparisonAudit | undefined {
	if (raw === undefined) return undefined;
	if (!isObj(raw)) {
		issues.push({
			field: "nullComparison",
			index: -1,
			message: "nullComparison must be an object { method, permutations, passed, mdeSummary?, note? }.",
		});
		return undefined;
	}
	const method = typeof raw.method === "string" ? raw.method.trim() : "";
	const bad: string[] = [];
	if (!method) bad.push('missing non-empty "method"');
	if (!isNonNegInt(raw.permutations)) bad.push('"permutations" must be a non-negative integer');
	if (typeof raw.passed !== "boolean") bad.push('"passed" must be a boolean');
	if (raw.mdeSummary !== undefined && typeof raw.mdeSummary !== "string")
		bad.push('"mdeSummary" must be a string');
	if (raw.note !== undefined && typeof raw.note !== "string") bad.push('"note" must be a string');
	if (bad.length > 0) {
		issues.push({ field: "nullComparison", index: -1, message: `nullComparison: ${bad.join("; ")}.` });
		return undefined;
	}
	const mdeSummary =
		typeof raw.mdeSummary === "string" && raw.mdeSummary.trim() ? raw.mdeSummary.trim() : undefined;
	const note = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : undefined;
	return {
		method,
		permutations: raw.permutations as number,
		passed: raw.passed as boolean,
		...(mdeSummary ? { mdeSummary } : {}),
		...(note ? { note } : {}),
	};
}

function parseOptionalFields(
	params: Record<string, unknown>,
	issues: ReportValidationIssue[],
): ScientificAuditFields {
	let scientificVerdict: ScientificVerdict | undefined;
	if (params.scientificVerdict !== undefined) {
		if (
			typeof params.scientificVerdict !== "string" ||
			!VALID_VERDICTS.has(params.scientificVerdict as ScientificVerdict)
		) {
			issues.push({
				field: "scientificVerdict",
				index: -1,
				message:
					'scientificVerdict must be "signal_detected", "no_signal_detected", "not_tested", or "not_applicable".',
			});
		} else {
			scientificVerdict = params.scientificVerdict as ScientificVerdict;
		}
	}
	let independentUnit: string | undefined;
	if (params.independentUnit !== undefined) {
		const trimmed = typeof params.independentUnit === "string" ? params.independentUnit.trim() : "";
		if (!trimmed) {
			issues.push({
				field: "independentUnit",
				index: -1,
				message: "independentUnit must be a non-empty string identifying the independent statistical unit.",
			});
		} else {
			independentUnit = trimmed;
		}
	}
	let testsExaminedCount: number | undefined;
	if (params.testsExaminedCount !== undefined) {
		if (!isNonNegInt(params.testsExaminedCount)) {
			issues.push({
				field: "testsExaminedCount",
				index: -1,
				message: "testsExaminedCount must be a non-negative integer.",
			});
		} else {
			testsExaminedCount = params.testsExaminedCount;
		}
	}
	const nullComparison = parseNullComparison(params.nullComparison, issues);
	return {
		...(scientificVerdict !== undefined ? { scientificVerdict } : {}),
		...(independentUnit !== undefined ? { independentUnit } : {}),
		...(nullComparison !== undefined ? { nullComparison } : {}),
		...(testsExaminedCount !== undefined ? { testsExaminedCount } : {}),
	};
}

function enforceReviewGate(
	fields: ScientificAuditFields,
	ctx: ScientificAuditContext,
	issues: ReportValidationIssue[],
): void {
	const sv = fields.scientificVerdict;
	if (!ctx.isReview || !sv || sv === "not_applicable") return;
	if (!fields.independentUnit) {
		issues.push({
			field: "independentUnit",
			index: -1,
			message:
				"independentUnit is required for review scientific verdicts (use independent biological units, not cells or technical replicates).",
		});
	}
	const minTests = sv === "not_tested" ? 0 : 1;
	if (fields.testsExaminedCount === undefined || fields.testsExaminedCount < minTests) {
		issues.push({
			field: "testsExaminedCount",
			index: -1,
			message: `testsExaminedCount must be an integer >= ${minTests} when scientificVerdict="${sv}".`,
		});
	}
	if (sv === "signal_detected" && ctx.verdict === "pass") {
		const nc = fields.nullComparison;
		if (!nc) {
			issues.push({
				field: "nullComparison",
				index: -1,
				message: 'nullComparison is required when scientificVerdict="signal_detected" and verdict="pass".',
			});
		} else if (!nc.passed) {
			issues.push({
				field: "nullComparison",
				index: -1,
				message:
					'Cannot approve verdict="pass" for scientificVerdict="signal_detected" when nullComparison.passed is false; use verdict="issue".',
			});
		} else if (nc.permutations < MIN_NULL_PERMUTATIONS && !nc.note) {
			issues.push({
				field: "nullComparison",
				index: -1,
				message: `nullComparison requires permutations >= ${MIN_NULL_PERMUTATIONS} (passed=true) or an explicit non-empty waiver note.`,
			});
		}
	}
	if (sv === "no_signal_detected" && ctx.verdict === "pass") {
		const hasNoFab = ctx.checksRun.some((c) => c.name === "no_fabricated_mechanism" && c.status === "passed");
		if (!hasNoFab) {
			issues.push({
				field: "checksRun",
				index: -1,
				message:
					'scientificVerdict="no_signal_detected" with verdict="pass" requires checksRun entry { name: "no_fabricated_mechanism", status: "passed" }.',
			});
		}
	}
}

/** Hard scientific-rigor gate for read-only `review` bot reports. */
export function validateScientificAudit(
	params: Record<string, unknown>,
	ctx: ScientificAuditContext,
): ScientificAuditValidationResult {
	const issues: ReportValidationIssue[] = [];
	const fields = parseOptionalFields(params, issues);
	if (issues.length === 0) enforceReviewGate(fields, ctx, issues);
	return { fields, issues };
}
