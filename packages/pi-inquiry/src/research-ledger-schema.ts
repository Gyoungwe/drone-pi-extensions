import {
	FINDING_VERDICT_CLASSES,
	type FindingVerdictClass,
	HYPOTHESIS_STATUSES,
	type HypothesisStatus,
	RESEARCH_LEDGER_VERDICTS,
	type ResearchLedger,
	type ResearchLedgerVerdict,
} from "./research-ledger-types.js";

export * from "./research-ledger-types.js";

export const RESEARCH_LEDGER_REL_PATH = ".pi/drone/inquiry/research-ledger.json";
export const RESEARCH_LEDGER_MAX_BYTES = 4 * 1024 * 1024;
export const RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE = "drone:research-ledger-context";
export const RESEARCH_LEDGER_UPDATED_TOPIC = "pi-inquiry:research-ledger-updated/v1";
export const RESEARCH_LEDGER_SUMMARY_TOPIC = "pi-inquiry:ledger-summary/v1";
export const LITERATURE_LOOKUP_TEXT_TOPIC = "drone:literature/lookup-text/v1";
export const FILES_DELIVERED_TOPIC = "drone:files-delivered/v1";
export const BOT_HANDOFF_RECORDED_TOPIC = "pi-bots:handoff-recorded/v1";

export const MAX_STATEMENT_CHARS = 500;
export const MAX_CLAIM_CHARS = 800;
export const MAX_SNIPPET_CHARS = 600;

const HYP_STATUS_SET = new Set<string>(HYPOTHESIS_STATUSES);
const VERDICT_CLASS_SET = new Set<string>(FINDING_VERDICT_CLASSES);
const LEDGER_VERDICT_SET = new Set<string>(RESEARCH_LEDGER_VERDICTS);
const SHA256_RE = /^[a-f0-9]{64}$/iu;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function hasAsciiControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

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
		hasAsciiControlChar(trimmed) ||
		trimmed.includes("\\") ||
		trimmed.startsWith("/") ||
		DRIVE_PREFIX_RE.test(trimmed)
	) {
		throw new Error(
			`${label} must be a workspace-relative path without control characters, absolute prefixes, or backslashes`,
		);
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

function validateActiveScopeShape(raw: unknown): void {
	if (raw === undefined) return;
	if (!isPlainObject(raw)) throw new Error("Research ledger activeScope must be an object");
	if (
		typeof raw.scopeVersion !== "number" ||
		!Number.isSafeInteger(raw.scopeVersion) ||
		raw.scopeVersion < 1
	) {
		throw new Error("Research ledger activeScope.scopeVersion must be a positive integer");
	}
	if (typeof raw.cohortLabel !== "string" || !raw.cohortLabel.trim()) {
		throw new Error("Research ledger activeScope.cohortLabel is required");
	}
	if (!Array.isArray(raw.manifestFiles) || typeof raw.manifestHash !== "string") {
		throw new Error("Research ledger activeScope missing manifestFiles or manifestHash");
	}
}

export function validateResearchLedger(raw: unknown): ResearchLedger {
	if (!isPlainObject(raw)) throw new Error("Research ledger must be a JSON object");
	if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
		throw new Error(`Unsupported research ledger schemaVersion: ${String(raw.schemaVersion)}`);
	}
	if (typeof raw.projectDir !== "string" || !raw.projectDir.trim()) {
		throw new Error("Research ledger missing projectDir");
	}
	validateLedgerVerdict(raw.currentVerdict);
	validateActiveScopeShape(raw.activeScope);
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
