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

export const FILE_DIGEST_MODES = ["full_sha256", "bounded_header"] as const;
export type FileDigestMode = (typeof FILE_DIGEST_MODES)[number];

export const TRACKED_FILE_ROLES = [
	"input_data",
	"metadata_table",
	"script",
	"figure",
	"table_output",
	"report",
] as const;
export type TrackedFileRole = (typeof TRACKED_FILE_ROLES)[number];

export interface TrackedFileDigest {
	readonly path: string;
	readonly role: TrackedFileRole;
	readonly mode: FileDigestMode;
	readonly digest: string;
	readonly sizeBytes: number;
	readonly mtimeMs: number;
	readonly capturedAt: string;
}

export interface ActiveResearchScope {
	readonly scopeVersion: number;
	readonly cohortLabel: string;
	readonly comparisonSpec?: string;
	readonly inclusionCriteria?: string;
	readonly manifestFiles: readonly TrackedFileDigest[];
	readonly manifestHash: string;
	readonly updatedAt: string;
	readonly updatedReason?: string;
}

export interface FindingScopeStamp {
	readonly scopeVersion: number;
	readonly cohortLabel: string;
	readonly manifestHash: string;
	readonly stampedAt: string;
}

export interface FindingScopeWaiver {
	readonly forScopeVersion: number;
	readonly reason: string;
	readonly waivedAt: string;
	readonly waivedBy: "human";
}

export const FILE_FRESHNESS_STATUSES = ["fresh", "stale_file", "missing_file", "untracked"] as const;
export type FileFreshnessStatus = (typeof FILE_FRESHNESS_STATUSES)[number];

export const SCOPE_ALIGNMENT_STATUSES = ["aligned", "scope_drift", "waived", "unscoped"] as const;
export type ScopeAlignmentStatus = (typeof SCOPE_ALIGNMENT_STATUSES)[number];

export interface FindingFreshnessEval {
	readonly fileFreshness: FileFreshnessStatus;
	readonly changedFiles: readonly string[];
	readonly missingFiles: readonly string[];
	readonly scopeStatus: ScopeAlignmentStatus;
	readonly scopeDiffSummary?: string;
}

export const EXECUTION_FACT_STATUSES = ["passed", "failed", "unknown", "not_run"] as const;
export type ExecutionFactStatus = (typeof EXECUTION_FACT_STATUSES)[number];

export const ARTIFACT_FACT_STATUSES = ["verified", "stale", "missing", "unverified"] as const;
export type ArtifactFactStatus = (typeof ARTIFACT_FACT_STATUSES)[number];

export const DOMAIN_CHECK_FACT_STATUSES = ["signal", "null_or_negative", "untested", "failed"] as const;
export type DomainCheckFactStatus = (typeof DOMAIN_CHECK_FACT_STATUSES)[number];

export const EXPLANATION_FACT_STATUSES = ["draft", "caveated", "deferred"] as const;
export type ExplanationFactStatus = (typeof EXPLANATION_FACT_STATUSES)[number];

export interface EvidenceFourFacts {
	readonly execution: ExecutionFactStatus;
	readonly artifact: ArtifactFactStatus;
	readonly domainCheck: DomainCheckFactStatus;
	readonly explanation: ExplanationFactStatus;
}

export interface FindingHumanReview {
	readonly dataVerified?: boolean;
	readonly dataVerifiedAt?: string;
	readonly interpretationEndorsed?: boolean;
	readonly interpretationEndorsedAt?: string;
	readonly reviewedAtFileHash?: string;
	readonly reviewedAtScopeVersion?: number;
	readonly note?: string;
}

export const HUMAN_REVIEW_VALIDITIES = [
	"current",
	"needs_recheck_file",
	"needs_recheck_scope",
	"needs_recheck_both",
] as const;
export type HumanReviewValidity = (typeof HUMAN_REVIEW_VALIDITIES)[number];

export const FINDING_ORIGINS = ["agent", "auto_capture", "session_extract"] as const;
export type FindingOrigin = (typeof FINDING_ORIGINS)[number];

export interface PendingScopeChange {
	readonly detectedAt: string;
	readonly changedFiles: readonly string[];
	readonly addedFiles: readonly string[];
	readonly removedFiles: readonly string[];
	readonly currentManifestFiles: readonly TrackedFileDigest[];
}

export interface LedgerFreshnessReport {
	readonly freshnessByFindingId: Readonly<Record<string, FindingFreshnessEval>>;
	readonly humanReviewValidityByFindingId: Readonly<Record<string, HumanReviewValidity>>;
	readonly pendingScopeChange: PendingScopeChange | null;
	readonly driftWarnings: readonly string[];
}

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
	readonly origin?: FindingOrigin;
	readonly autoCaptureKey?: string;
	readonly trackedFiles?: readonly TrackedFileDigest[];
	readonly scopeStamp?: FindingScopeStamp;
	readonly scopeWaiver?: FindingScopeWaiver;
	readonly facts?: EvidenceFourFacts;
	readonly humanReview?: FindingHumanReview;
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
	readonly schemaVersion: 1 | 2;
	readonly projectDir: string;
	readonly currentVerdict: ResearchLedgerVerdict;
	readonly verdictRationale?: string;
	readonly linkedPlanId?: string;
	readonly activeScope?: ActiveResearchScope;
	readonly hypotheses: readonly ResearchHypothesis[];
	readonly findings: readonly ResearchFinding[];
	readonly nullChecks: readonly NullCheckRecord[];
	readonly auditMeta: ResearchLedgerAuditMeta;
}
