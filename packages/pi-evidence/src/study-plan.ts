import { digestJson, isSha256 } from "./digest.js";

export const FROZEN_ANALYSIS_PLAN_FORMAT = "drone-frozen-analysis-plan" as const;
export const FROZEN_ANALYSIS_PLAN_VERSION = 1 as const;

export type StudySampleSize = number | Readonly<Record<string, number>>;

export interface BioStudyPlan {
	readonly studyId: string;
	readonly hypothesisId: string;
	readonly planVersion?: number;
	readonly methodId?: string;
	readonly inputDigests?: Readonly<Record<string, string>>;
	readonly groups: readonly string[];
	readonly sampleSizePerGroup: StudySampleSize;
	readonly powerEstimate?: number;
	readonly batchCovariates: readonly string[];
	readonly controls: readonly string[];
	readonly statisticalTests: readonly string[];
	readonly multipleTestingCorrection: string;
	readonly acceptanceCriteria: readonly string[];
	readonly frozenAt?: string;
}

export interface FrozenAnalysisPlan extends BioStudyPlan {
	readonly format: typeof FROZEN_ANALYSIS_PLAN_FORMAT;
	readonly version: typeof FROZEN_ANALYSIS_PLAN_VERSION;
	readonly frozenAt: string;
	readonly planSha256: string;
}

export interface LiteratureEvidenceRef {
	readonly doi?: string;
	readonly pmid?: string;
	readonly excerptSha256?: string;
	readonly passageQuote?: string;
	readonly section?: string;
}

type FrozenPlanBody = Omit<FrozenAnalysisPlan, "planSha256">;

function asObject(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function readRequiredString(value: unknown, label: string, maxLength = 256): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
	const trimmed = value.trim();
	if (trimmed.length > maxLength) throw new Error(`${label} exceeds ${maxLength} characters`);
	return trimmed;
}

function readOptionalString(value: unknown, label: string, maxLength = 512): string | undefined {
	if (value === undefined) return undefined;
	return readRequiredString(value, label, maxLength);
}

function readStringList(
	value: unknown,
	label: string,
	options: { readonly nonEmpty?: boolean } = {},
): readonly string[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
	const normalized = value.map((item, index) => readRequiredString(item, `${label}[${index}]`, 512));
	if (options.nonEmpty && normalized.length === 0) throw new Error(`${label} must be a non-empty array`);
	return normalized;
}

function readPositiveInt(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
		throw new Error(`${label} must be a positive integer`);
	return value;
}

function readSampleSize(value: unknown, groups: readonly string[]): StudySampleSize {
	if (typeof value === "number") return readPositiveInt(value, "sampleSizePerGroup");
	const record = asObject(value, "sampleSizePerGroup");
	const keys = Object.keys(record);
	if (keys.length === 0) throw new Error("sampleSizePerGroup object must not be empty");
	const normalized: Record<string, number> = {};
	for (const key of keys.sort()) {
		if (!groups.includes(key)) throw new Error(`sampleSizePerGroup key "${key}" is not listed in groups`);
		normalized[key] = readPositiveInt(record[key], `sampleSizePerGroup.${key}`);
	}
	return normalized;
}

function readPowerEstimate(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1)
		throw new Error("powerEstimate must be a number in (0, 1]");
	return value;
}

function readIsoTimestamp(value: unknown, fallback?: string): string {
	const raw = value === undefined ? fallback : value;
	const text = readRequiredString(raw, "frozenAt", 64);
	if (Number.isNaN(Date.parse(text))) throw new Error("frozenAt must be a valid ISO-8601 timestamp");
	return text;
}

function readInputDigests(value: unknown): Readonly<Record<string, string>> | undefined {
	if (value === undefined) return undefined;
	const record = asObject(value, "inputDigests");
	const keys = Object.keys(record).sort();
	if (keys.length === 0) return undefined;
	const normalized: Record<string, string> = {};
	for (const key of keys) {
		const trimmedKey = readRequiredString(key, "inputDigests key", 256);
		const digest = readRequiredString(record[key], `inputDigests.${trimmedKey}`, 64).toLowerCase();
		if (!isSha256(digest)) throw new Error(`inputDigests.${trimmedKey} must be a valid SHA-256 digest`);
		normalized[trimmedKey] = digest;
	}
	return normalized;
}

function normalizeStudyPlanBody(raw: unknown, fallbackNow?: string): FrozenPlanBody {
	const input = asObject(raw, "studyPlan");
	const studyId = readRequiredString(input.studyId, "studyId", 128);
	const hypothesisId = readRequiredString(input.hypothesisId, "hypothesisId", 128);
	const planVersion =
		input.planVersion === undefined ? undefined : readPositiveInt(input.planVersion, "planVersion");
	const methodId = readOptionalString(input.methodId, "methodId", 128);
	const inputDigests = readInputDigests(input.inputDigests);
	const groups = readStringList(input.groups, "groups", { nonEmpty: true });
	if (new Set(groups).size !== groups.length) throw new Error("groups must not contain duplicates");
	const sampleSizePerGroup = readSampleSize(input.sampleSizePerGroup, groups);
	const powerEstimate = readPowerEstimate(input.powerEstimate);
	const batchCovariates =
		input.batchCovariates === undefined ? [] : readStringList(input.batchCovariates, "batchCovariates");
	const controls = input.controls === undefined ? [] : readStringList(input.controls, "controls");
	const statisticalTests = readStringList(input.statisticalTests, "statisticalTests", { nonEmpty: true });
	const multipleTestingCorrection = readRequiredString(
		input.multipleTestingCorrection,
		"multipleTestingCorrection",
		128,
	);
	const acceptanceCriteria = readStringList(input.acceptanceCriteria, "acceptanceCriteria", {
		nonEmpty: true,
	});
	const frozenAt = readIsoTimestamp(input.frozenAt, fallbackNow);
	return {
		format: FROZEN_ANALYSIS_PLAN_FORMAT,
		version: FROZEN_ANALYSIS_PLAN_VERSION,
		studyId,
		hypothesisId,
		...(planVersion === undefined ? {} : { planVersion }),
		...(methodId === undefined ? {} : { methodId }),
		...(inputDigests === undefined ? {} : { inputDigests }),
		groups,
		sampleSizePerGroup,
		...(powerEstimate === undefined ? {} : { powerEstimate }),
		batchCovariates,
		controls,
		statisticalTests,
		multipleTestingCorrection,
		acceptanceCriteria,
		frozenAt,
	};
}

/** Deterministic SHA-256 digest over a normalized frozen bio study plan content body (excluding `frozenAt`). */
export function computeStudyPlanSha256(body: FrozenPlanBody | Omit<FrozenPlanBody, "frozenAt">): string {
	const { frozenAt: _ignored, ...content } = body as FrozenPlanBody;
	return digestJson(content);
}

/** Deterministic SHA-256 digest over a legacy v1 frozen bio study plan body (including `frozenAt`). */
function computeLegacyV1StudyPlanSha256(body: FrozenPlanBody): string {
	return digestJson(body);
}

/** Validate a bio study plan and attach its deterministic SHA-256 freeze digest. */
export function freezeBioStudyPlan(raw: unknown, now = new Date().toISOString()): FrozenAnalysisPlan {
	const body = normalizeStudyPlanBody(raw, now);
	return { ...body, planSha256: computeStudyPlanSha256(body) };
}

/** Detect whether an input object uses the frozen bio study plan contract. */
export function isFrozenAnalysisPlanInput(raw: unknown): boolean {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const candidate = raw as Record<string, unknown>;
	return candidate.format === FROZEN_ANALYSIS_PLAN_FORMAT;
}

/** Validate a frozen analysis plan and verify its SHA-256 digest against tampering. */
export function validateFrozenAnalysisPlan(raw: unknown, expectedPlanSha256?: string): FrozenAnalysisPlan {
	const input = asObject(raw, "frozenAnalysisPlan");
	if (input.format !== FROZEN_ANALYSIS_PLAN_FORMAT)
		throw new Error(`Invalid frozen analysis plan format: expected ${FROZEN_ANALYSIS_PLAN_FORMAT}`);
	if (input.version !== FROZEN_ANALYSIS_PLAN_VERSION)
		throw new Error("Unsupported frozen analysis plan version");
	if (!isSha256(input.planSha256)) throw new Error("planSha256 must be a valid SHA-256 digest");
	const body = normalizeStudyPlanBody(input);
	const canonical = computeStudyPlanSha256(body);
	const declared = input.planSha256.toLowerCase();
	const matchedDigest =
		declared === canonical
			? canonical
			: declared === computeLegacyV1StudyPlanSha256(body)
				? declared
				: undefined;
	if (!matchedDigest) {
		throw new Error(`Frozen analysis plan SHA-256 mismatch: expected ${canonical}, got ${input.planSha256}`);
	}
	if (expectedPlanSha256 !== undefined) {
		if (!isSha256(expectedPlanSha256)) throw new Error("expectedPlanSha256 must be a valid SHA-256 digest");
		if (expectedPlanSha256.toLowerCase() !== matchedDigest) {
			throw new Error(
				`Frozen analysis plan does not match expectedPlanSha256: expected ${expectedPlanSha256}, actual ${matchedDigest}`,
			);
		}
	}
	return { ...body, planSha256: matchedDigest };
}

/** Validate upstream literature citations (DOI/PMID + optional excerpt SHA-256) bound to a capsule. */
export function validateLiteratureRefs(raw: unknown): readonly LiteratureEvidenceRef[] {
	if (!Array.isArray(raw)) throw new Error("literatureRefs must be an array");
	return raw.map((item, index) => {
		const record = asObject(item, `literatureRefs[${index}]`);
		const doi = readOptionalString(record.doi, `literatureRefs[${index}].doi`, 256);
		const pmid = readOptionalString(record.pmid, `literatureRefs[${index}].pmid`, 64);
		if (!doi && !pmid) throw new Error(`literatureRefs[${index}] requires doi or pmid`);
		const excerptSha256 = readOptionalString(
			record.excerptSha256,
			`literatureRefs[${index}].excerptSha256`,
			64,
		);
		if (excerptSha256 !== undefined && !isSha256(excerptSha256))
			throw new Error(`literatureRefs[${index}].excerptSha256 must be a valid SHA-256 digest`);
		const passageQuote = readOptionalString(
			record.passageQuote,
			`literatureRefs[${index}].passageQuote`,
			2000,
		);
		const section = readOptionalString(record.section, `literatureRefs[${index}].section`, 256);
		return {
			...(doi ? { doi } : {}),
			...(pmid ? { pmid } : {}),
			...(excerptSha256 ? { excerptSha256: excerptSha256.toLowerCase() } : {}),
			...(passageQuote ? { passageQuote } : {}),
			...(section ? { section } : {}),
		};
	});
}
