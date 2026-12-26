export const RESEARCH_LEDGER_REL_PATH = ".pi/drone/inquiry/research-ledger.json";
export const RESEARCH_LEDGER_MAX_BYTES = 4 * 1024 * 1024;
export const RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE = "drone:research-ledger-context";
export const RESEARCH_LEDGER_UPDATED_TOPIC = "pi-inquiry:research-ledger-updated/v1";
export const RESEARCH_LEDGER_SUMMARY_TOPIC = "pi-inquiry:ledger-summary/v1";
export const LITERATURE_LOOKUP_TEXT_TOPIC = "drone:literature/lookup-text/v1";

export const MAX_STATEMENT_CHARS = 500;
export const MAX_CLAIM_CHARS = 800;
export const MAX_SNIPPET_CHARS = 600;

export const HYPOTHESIS_STATUSES = ["pending", "testing", "supported", "rejected"] as const;
export type HypothesisStatus = (typeof HYPOTHESIS_STATUSES)[number];

export const FINDING_VERDICT_CLASSES = ["supported", "exploratory"] as const;
export type FindingVerdictClass = (typeof FINDING_VERDICT_CLASSES)[number];

export const CITATION_VALIDATION_STATUSES = [
	"verified",
	"verified_normalized",
	"mismatch",
	"unchecked",
] as const;
export type CitationValidationStatus = (typeof CITATION_VALIDATION_STATUSES)[number];

export const RESEARCH_LEDGER_VERDICTS = ["signal_detected", "no_signal_detected", "not_tested"] as const;
export type ResearchLedgerVerdict = (typeof RESEARCH_LEDGER_VERDICTS)[number];

export type CitationMatchedSource = "session_cache" | "literature_vault_abstract" | "literature_vault_pdf";

export interface ResearchHypothesis {
	readonly id: string;
	readonly statement: string;
	readonly status: HypothesisStatus;
	readonly independentUnit?: string;
	readonly rejectionReason?: string;
	readonly planSha256?: string;
	readonly experimentAttemptIds?: readonly string[];
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface FindingCitation {
	readonly refId: string;
	readonly snippet: string;
	readonly validationStatus: CitationValidationStatus;
	readonly matchedSource?: CitationMatchedSource;
	readonly matchedPage?: number;
	readonly overlapHint?: number;
	readonly checkedAt: string;
}

export interface ResearchFinding {
	readonly id: string;
	readonly hypothesisId?: string;
	readonly claim: string;
	readonly verdictClass: FindingVerdictClass;
	readonly statisticalSummary?: string;
	readonly scriptPaths?: readonly string[];
	readonly figurePaths?: readonly string[];
	readonly citations: readonly FindingCitation[];
	readonly createdAt: string;
}

export interface NullCheckRecord {
	readonly id: string;
	readonly hypothesisId?: string;
	readonly independentUnit: string;
	readonly method: string;
	readonly permutations: number;
	readonly empiricalP?: number;
	readonly mdeSummary?: string;
	readonly passed: boolean;
	readonly scriptPath?: string;
	readonly recordedAt: string;
}

export interface ResearchLedgerAuditMeta {
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastSessionId?: string;
	readonly lastModel?: string;
	readonly reviewHandoffId?: string;
}

export interface ResearchLedger {
	readonly schemaVersion: 1;
	readonly projectDir: string;
	readonly currentVerdict: ResearchLedgerVerdict;
	readonly verdictRationale?: string;
	readonly linkedPlanId?: string;
	readonly hypotheses: readonly ResearchHypothesis[];
	readonly findings: readonly ResearchFinding[];
	readonly nullChecks: readonly NullCheckRecord[];
	readonly auditMeta: ResearchLedgerAuditMeta;
}

const HYP_STATUS_SET = new Set<string>(HYPOTHESIS_STATUSES);
const VERDICT_CLASS_SET = new Set<string>(FINDING_VERDICT_CLASSES);
const LEDGER_VERDICT_SET = new Set<string>(RESEARCH_LEDGER_VERDICTS);
const SHA256_RE = /^[a-f0-9]{64}$/iu;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function validateBoundedText(raw: unknown, label: string, maxLen: number): string {
	if (typeof raw !== "string" || !raw.trim()) throw new Error(`${label} is required`);
	const trimmed = raw.trim();
	if (trimmed.length > maxLen) throw new Error(`${label} exceeds ${maxLen} characters`);
	return trimmed;
}

export function validateOptionalBoundedText(raw: unknown, label: string, maxLen: number): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	return validateBoundedText(raw, label, maxLen);
}

export function validateLedgerRelativePath(raw: unknown, label: string): string {
	if (typeof raw !== "string" || !raw.trim()) throw new Error(`${label} must be a non-empty relative path`);
	const trimmed = raw.trim();
	if (
		trimmed.includes("\u0000") ||
		trimmed.includes("\\") ||
		trimmed.startsWith("/") ||
		DRIVE_PREFIX_RE.test(trimmed)
	) {
		throw new Error(`${label} must be a workspace-relative path without absolute prefixes or backslashes`);
	}
	const segments = trimmed.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
		throw new Error(`${label} cannot contain empty, '.', or '..' path segments`);
	}
	return segments.join("/");
}

export function validateRelativePathList(raw: unknown, label: string): readonly string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error(`${label} must be an array of workspace-relative paths`);
	return raw.map((item, idx) => validateLedgerRelativePath(item, `${label}[${idx}]`));
}

export function validateHypothesisStatus(raw: unknown): HypothesisStatus {
	if (typeof raw !== "string" || !HYP_STATUS_SET.has(raw)) {
		throw new Error(`status must be one of: ${HYPOTHESIS_STATUSES.join(", ")}`);
	}
	return raw as HypothesisStatus;
}

export function validateFindingVerdictClass(raw: unknown): FindingVerdictClass {
	if (typeof raw !== "string" || !VERDICT_CLASS_SET.has(raw)) {
		throw new Error(`verdictClass must be one of: ${FINDING_VERDICT_CLASSES.join(", ")}`);
	}
	return raw as FindingVerdictClass;
}

export function validateLedgerVerdict(raw: unknown): ResearchLedgerVerdict {
	if (typeof raw !== "string" || !LEDGER_VERDICT_SET.has(raw)) {
		throw new Error(`currentVerdict must be one of: ${RESEARCH_LEDGER_VERDICTS.join(", ")}`);
	}
	return raw as ResearchLedgerVerdict;
}

export function validateOptionalSha256(raw: unknown, label: string): string | undefined {
	const value = validateOptionalBoundedText(raw, label, 64);
	if (value && !SHA256_RE.test(value)) throw new Error(`${label} must be a 64-char SHA-256 hex digest`);
	return value?.toLowerCase();
}

export function validateResearchLedger(raw: unknown): ResearchLedger {
	if (!isPlainObject(raw)) throw new Error("Research ledger must be a JSON object");
	if (raw.schemaVersion !== 1)
		throw new Error(`Unsupported research ledger schemaVersion: ${String(raw.schemaVersion)}`);
	if (typeof raw.projectDir !== "string" || !raw.projectDir.trim())
		throw new Error("Research ledger missing projectDir");
	validateLedgerVerdict(raw.currentVerdict);
	if (!Array.isArray(raw.hypotheses) || !Array.isArray(raw.findings) || !Array.isArray(raw.nullChecks)) {
		throw new Error("Research ledger missing hypotheses, findings, or nullChecks arrays");
	}
	if (
		!isPlainObject(raw.auditMeta) ||
		typeof raw.auditMeta.createdAt !== "string" ||
		typeof raw.auditMeta.updatedAt !== "string"
	) {
		throw new Error("Research ledger missing valid auditMeta");
	}
	return raw as unknown as ResearchLedger;
}

export const researchLedgerParameters = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: [
				"add_hypothesis",
				"update_hypothesis",
				"record_finding",
				"record_null_check",
				"set_verdict",
				"list",
				"summary",
			],
		},
		hypothesisId: { type: "string" },
		id: { type: "string" },
		statement: { type: "string" },
		status: { type: "string", enum: [...HYPOTHESIS_STATUSES] },
		independentUnit: { type: "string" },
		rejectionReason: { type: "string" },
		planSha256: { type: "string" },
		experimentAttemptIds: { type: "array", items: { type: "string" } },
		claim: { type: "string" },
		verdictClass: { type: "string", enum: [...FINDING_VERDICT_CLASSES] },
		statisticalSummary: { type: "string" },
		scriptPaths: { type: "array", items: { type: "string" } },
		figurePaths: { type: "array", items: { type: "string" } },
		citations: {
			type: "array",
			items: {
				type: "object",
				properties: { refId: { type: "string" }, snippet: { type: "string" } },
				required: ["refId", "snippet"],
			},
		},
		method: { type: "string" },
		permutations: { type: "integer", minimum: 0 },
		empiricalP: { type: "number" },
		mdeSummary: { type: "string" },
		passed: { type: "boolean" },
		scriptPath: { type: "string" },
		currentVerdict: { type: "string", enum: [...RESEARCH_LEDGER_VERDICTS] },
		verdictRationale: { type: "string" },
		linkedPlanId: { type: "string" },
		reviewHandoffId: { type: "string" },
	},
	required: ["action"],
};
