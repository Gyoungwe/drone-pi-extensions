import {
	ARTIFACT_FACT_STATUSES,
	DOMAIN_CHECK_FACT_STATUSES,
	EXECUTION_FACT_STATUSES,
	EXPLANATION_FACT_STATUSES,
	FINDING_VERDICT_CLASSES,
	type FindingVerdictClass,
	HYPOTHESIS_STATUSES,
	type HypothesisStatus,
	RESEARCH_LEDGER_VERDICTS,
	type ResearchFinding,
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
export const BOT_RECEIPT_TOPIC = "pi-bots:bot.receipt/v1";

export const MAX_STATEMENT_CHARS = 500;
export const MAX_CLAIM_CHARS = 800;
export const MAX_SNIPPET_CHARS = 600;

const HYP_STATUS_SET = new Set<string>(HYPOTHESIS_STATUSES);
const VERDICT_CLASS_SET = new Set<string>(FINDING_VERDICT_CLASSES);
const LEDGER_VERDICT_SET = new Set<string>(RESEARCH_LEDGER_VERDICTS);
const EXEC_FACT_SET = new Set<string>(EXECUTION_FACT_STATUSES);
const ART_FACT_SET = new Set<string>(ARTIFACT_FACT_STATUSES);
const DOMAIN_FACT_SET = new Set<string>(DOMAIN_CHECK_FACT_STATUSES);
const EXP_FACT_SET = new Set<string>(EXPLANATION_FACT_STATUSES);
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

export function ownProp(obj: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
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
	const scopeVersion = ownProp(raw, "scopeVersion");
	if (typeof scopeVersion !== "number" || !Number.isSafeInteger(scopeVersion) || scopeVersion < 1) {
		throw new Error("Research ledger activeScope.scopeVersion must be a positive integer");
	}
	const cohortLabel = ownProp(raw, "cohortLabel");
	if (typeof cohortLabel !== "string" || !cohortLabel.trim()) {
		throw new Error("Research ledger activeScope.cohortLabel is required");
	}
	if (!Array.isArray(ownProp(raw, "manifestFiles")) || typeof ownProp(raw, "manifestHash") !== "string") {
		throw new Error("Research ledger activeScope missing manifestFiles or manifestHash");
	}
}

function normalizeOwnFinding(raw: unknown, idx: number): ResearchFinding {
	if (!isPlainObject(raw)) throw new Error(`Research ledger findings[${idx}] must be an object`);
	const facts = ownProp(raw, "facts");
	let cleanFacts: Record<string, unknown> | undefined;
	if (facts !== undefined) {
		if (!isPlainObject(facts)) throw new Error(`Research ledger findings[${idx}].facts must be an object`);
		const execution = ownProp(facts, "execution");
		if (typeof execution !== "string" || !EXEC_FACT_SET.has(execution)) {
			throw new Error(`Invalid findings[${idx}].facts.execution: ${String(execution)}`);
		}
		const artifact = ownProp(facts, "artifact");
		if (typeof artifact !== "string" || !ART_FACT_SET.has(artifact)) {
			throw new Error(`Invalid findings[${idx}].facts.artifact: ${String(artifact)}`);
		}
		const domainCheck = ownProp(facts, "domainCheck");
		if (typeof domainCheck !== "string" || !DOMAIN_FACT_SET.has(domainCheck)) {
			throw new Error(`Invalid findings[${idx}].facts.domainCheck: ${String(domainCheck)}`);
		}
		const explanation = ownProp(facts, "explanation");
		if (typeof explanation !== "string" || !EXP_FACT_SET.has(explanation)) {
			throw new Error(`Invalid findings[${idx}].facts.explanation: ${String(explanation)}`);
		}
		cleanFacts = { execution, artifact, domainCheck, explanation };
	}
	const scopeWaiver = ownProp(raw, "scopeWaiver");
	let cleanWaiver: Record<string, unknown> | undefined;
	if (scopeWaiver !== undefined) {
		if (!isPlainObject(scopeWaiver) || ownProp(scopeWaiver, "waivedBy") !== "human") {
			throw new Error(`Invalid findings[${idx}].scopeWaiver: waivedBy must be "human"`);
		}
		const ver = ownProp(scopeWaiver, "forScopeVersion");
		if (typeof ver !== "number" || !Number.isSafeInteger(ver) || ver < 1) {
			throw new Error(`Invalid findings[${idx}].scopeWaiver.forScopeVersion`);
		}
		cleanWaiver = { ...scopeWaiver };
	}
	const humanReview = ownProp(raw, "humanReview");
	let cleanReview: Record<string, unknown> | undefined;
	if (humanReview !== undefined) {
		if (!isPlainObject(humanReview)) {
			throw new Error(`Invalid findings[${idx}].humanReview: must be an object`);
		}
		const dv = ownProp(humanReview, "dataVerified");
		if (dv !== undefined && typeof dv !== "boolean") {
			throw new Error(`Invalid findings[${idx}].humanReview.dataVerified`);
		}
		const ie = ownProp(humanReview, "interpretationEndorsed");
		if (ie !== undefined && typeof ie !== "boolean") {
			throw new Error(`Invalid findings[${idx}].humanReview.interpretationEndorsed`);
		}
		cleanReview = { ...humanReview };
	}
	const scopeStamp = ownProp(raw, "scopeStamp");
	const cleanFinding: Record<string, unknown> = { ...raw };
	if (cleanFacts) cleanFinding.facts = cleanFacts;
	if (cleanWaiver) cleanFinding.scopeWaiver = cleanWaiver;
	if (cleanReview) cleanFinding.humanReview = cleanReview;
	if (isPlainObject(scopeStamp)) cleanFinding.scopeStamp = { ...scopeStamp };
	return cleanFinding as unknown as ResearchFinding;
}

export function validateResearchLedger(raw: unknown): ResearchLedger {
	if (!isPlainObject(raw)) throw new Error("Research ledger must be a JSON object");
	const schemaVersion = ownProp(raw, "schemaVersion");
	if (schemaVersion !== 1 && schemaVersion !== 2) {
		throw new Error(`Unsupported research ledger schemaVersion: ${String(schemaVersion)}`);
	}
	const projectDir = ownProp(raw, "projectDir");
	if (typeof projectDir !== "string" || !projectDir.trim()) {
		throw new Error("Research ledger missing projectDir");
	}
	const currentVerdict = validateLedgerVerdict(ownProp(raw, "currentVerdict"));
	const rawScope = ownProp(raw, "activeScope");
	validateActiveScopeShape(rawScope);
	const hypotheses = ownProp(raw, "hypotheses");
	const findings = ownProp(raw, "findings");
	const nullChecks = ownProp(raw, "nullChecks");
	if (!Array.isArray(hypotheses) || !Array.isArray(findings) || !Array.isArray(nullChecks)) {
		throw new Error("Research ledger missing hypotheses, findings, or nullChecks arrays");
	}
	const cleanFindings = findings.map((f, i) => normalizeOwnFinding(f, i));
	const auditMeta = ownProp(raw, "auditMeta");
	if (
		!isPlainObject(auditMeta) ||
		typeof ownProp(auditMeta, "createdAt") !== "string" ||
		typeof ownProp(auditMeta, "updatedAt") !== "string"
	) {
		throw new Error("Research ledger missing valid auditMeta");
	}
	const cleanLedger: Record<string, unknown> = {
		...raw,
		schemaVersion,
		projectDir,
		currentVerdict,
		hypotheses,
		findings: cleanFindings,
		nullChecks,
		auditMeta: { ...auditMeta },
	};
	if (isPlainObject(rawScope)) cleanLedger.activeScope = { ...rawScope };
	return cleanLedger as unknown as ResearchLedger;
}
