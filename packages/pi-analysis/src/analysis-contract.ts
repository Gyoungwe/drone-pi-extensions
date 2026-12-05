import { createHash } from "node:crypto";

/**
 * Host-neutral analysis contract owned by this package (moved here from the retired
 * plugin-api 3.0.0 ABI in T732; formats and snapshot hashes are unchanged).
 */
export const ANALYSIS_CONTRACT_VERSION = 1 as const;
export type AnalysisMode = "exploratory" | "inferential";
export type AnalysisDomain = "bioinformatics" | "genomics" | "transcriptomics" | "proteomics" | "other";
export type AnalysisResearchStage = "design" | "readiness" | "execution" | "review" | "delivery";
export type AnalysisSideEffect =
	| "read-only"
	| "network"
	| "project-write"
	| "code-execution"
	| "external-service";
export type AnalysisGateSeverity = "pause" | "block";
export type AnalysisGateCode =
	| "scientific-ambiguity"
	| "missing-data"
	| "missing-biological-replicates"
	| "reference-mismatch"
	| "unsupported-method";

export interface AnalysisIdentity {
	readonly id: string;
	readonly version: string;
}

export interface AnalysisGate {
	readonly code: AnalysisGateCode;
	readonly severity: AnalysisGateSeverity;
	readonly message: string;
	readonly evidenceKey: string;
}

export interface AnalysisReadiness {
	readonly ok: boolean;
	readonly inferentialClaimsAllowed: boolean;
	readonly gates: readonly AnalysisGate[];
	readonly warnings: readonly string[];
}

export interface AnalysisContext {
	readonly version: typeof ANALYSIS_CONTRACT_VERSION;
	readonly id: string;
	readonly question: string;
	readonly assay: string;
	readonly mode: AnalysisMode;
	readonly adapter?: AnalysisIdentity;
}

export interface AnalysisSchemaField {
	readonly id: string;
	readonly type: "file" | "table" | "metadata" | "metric" | "report";
	readonly required: boolean;
	readonly formats?: readonly string[];
}

export interface AnalysisDatasetFileRef {
	readonly path: string;
	readonly bytes?: number;
	readonly sha256?: string;
}

export interface AnalysisAdapterContract {
	readonly schemaVersion: typeof ANALYSIS_CONTRACT_VERSION;
	readonly assay: string;
	readonly domain: AnalysisDomain;
	readonly researchStages: readonly AnalysisResearchStage[];
	readonly inputs: readonly AnalysisSchemaField[];
	readonly outputs: readonly AnalysisSchemaField[];
	readonly capabilities: readonly string[];
	readonly sideEffects: readonly AnalysisSideEffect[];
	readonly evidenceTypes: readonly string[];
	readonly workflow?: AnalysisIdentity;
}

export interface AnalysisReviewCheck {
	readonly id: string;
	readonly passed: boolean;
	readonly detail: string;
}

/** Sorted-key JSON; `undefined` encodes as null so snapshot hashes match the former plugin-api. */
function stableContractJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableContractJson).join(",")}]`;
	const object = value as Record<string, unknown>;
	return `{${Object.keys(object)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableContractJson(object[key])}`)
		.join(",")}}`;
}

export function analysisAdapterSnapshotSha256(
	adapter: Pick<AnalysisAdapter, "identity" | "contract">,
): string {
	const json = stableContractJson({ identity: adapter.identity, contract: adapter.contract });
	return createHash("sha256").update(json).digest("hex");
}

export function createAnalysisContext(input: {
	id: string;
	question: string;
	assay: string;
	mode: AnalysisMode;
	adapter: AnalysisIdentity;
}): AnalysisContext {
	const clean = (value: string, label: string, max: number) => {
		const text = value.normalize("NFKC").replaceAll(/\s+/g, " ").trim();
		if (!text || text.length > max) throw new Error(`${label} must be a non-empty bounded string`);
		return text;
	};
	const id = clean(input.id, "Analysis id", 128);
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) throw new Error("Analysis id contains unsafe characters");
	return {
		version: ANALYSIS_CONTRACT_VERSION,
		id,
		question: clean(input.question, "Analysis question", 512),
		assay: clean(input.assay, "Assay", 128),
		mode: input.mode,
		adapter: input.adapter,
	};
}

/** Host maps its ComputePreflightJobSpec into this immutable portable shape. */
export interface AnalysisComputePlanInput {
	readonly workflow?: unknown;
	readonly outputs?: readonly (string | { readonly path: string })[];
	readonly dataDesign?: {
		readonly rows?: readonly Readonly<Record<string, unknown>>[];
		readonly dataset?: { readonly files?: readonly AnalysisDatasetFileRef[] };
		readonly sampleSheet?: { readonly idColumn: string };
		readonly analysisPlan?: {
			readonly id?: string;
			readonly alpha?: number;
			readonly covariates?: readonly string[];
			readonly methodPlan?: AnalysisScientificPlan;
		};
	};
}

export interface AnalysisArtifactEvidence {
	readonly path: string;
	readonly bytes?: number;
	readonly sha256?: string;
	readonly text?: string;
	/** Scope of the text shown to the reviewer, independent of full-file validation. */
	readonly textCoverage?: {
		readonly capturedBytes: number;
		readonly totalBytes: number;
		readonly complete: boolean;
	};
}

export interface AnalysisArtifactRef {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
}

/** Host permits only this collection's immutable manifest identities. */
export interface AnalysisArtifactReader {
	lines(ref: AnalysisArtifactRef): AsyncIterable<string>;
}

/** The adapter validates and owns content; hosts persist this exact snapshot. */
export interface AnalysisScientificPlan {
	readonly schemaVersion: 1;
	readonly kind: string;
	readonly sha256: string;
	readonly content: Readonly<Record<string, unknown>>;
}

export interface AnalysisNumericalComparatorPolicy {
	readonly identity: AnalysisIdentity;
	readonly sha256: string;
	readonly contract: {
		readonly keyColumns: readonly string[];
		readonly columns: readonly {
			readonly column: string;
			readonly unit: string;
			readonly absoluteTolerance: number;
			readonly relativeTolerance: number;
		}[];
		readonly endpoints: readonly string[];
	};
}
export interface AnalysisNumericalComparisonInput {
	readonly context: AnalysisContext;
	readonly method: AnalysisIdentity;
	readonly scientificPlan: AnalysisScientificPlan;
	readonly expected: {
		readonly artifacts: readonly AnalysisArtifactEvidence[];
		readonly reader: AnalysisArtifactReader;
	};
	readonly actual: {
		readonly artifacts: readonly AnalysisArtifactEvidence[];
		readonly reader: AnalysisArtifactReader;
	};
}
export interface AnalysisNumericalComparison {
	readonly policy: AnalysisNumericalComparatorPolicy;
	readonly equivalent: boolean;
	readonly checks: readonly AnalysisReviewCheck[];
	readonly statistics: Readonly<Record<string, number>>;
}
export interface AnalysisNumericalComparator {
	readonly policy: AnalysisNumericalComparatorPolicy;
	compare(input: AnalysisNumericalComparisonInput): Promise<AnalysisNumericalComparison>;
}

export interface AnalysisArtifactValidation {
	readonly checks: readonly AnalysisReviewCheck[];
	readonly executionEvidence?: {
		readonly path: string;
		readonly sha256: string;
		readonly content: Readonly<Record<string, unknown>>;
	};
	readonly summaries: readonly {
		readonly path: string;
		readonly sha256: string;
		readonly policy: AnalysisIdentity;
		readonly coverage: "full-file";
		readonly rows: number;
		readonly validRows: number;
		readonly naCounts: Readonly<Record<string, number>>;
		readonly statistics: Readonly<Record<string, number>>;
	}[];
}

export interface AnalysisArtifactValidationInput {
	readonly context: AnalysisContext;
	readonly method: AnalysisIdentity;
	readonly artifacts: readonly AnalysisArtifactEvidence[];
	readonly reader: AnalysisArtifactReader;
	readonly scientificPlan?: AnalysisScientificPlan;
}

export interface AnalysisAdapterPlan {
	readonly method: AnalysisIdentity;
	readonly requiredOutputs: readonly string[];
	readonly assessment: AnalysisReadiness;
	readonly adapterSnapshotSha256: string;
	readonly scientificPlan?: AnalysisScientificPlan;
}

export interface AnalysisAdapter {
	readonly identity: AnalysisIdentity;
	readonly contract: AnalysisAdapterContract;
	supports(assay: string): boolean;
	buildPlan(context: AnalysisContext, spec: AnalysisComputePlanInput, evidence: unknown): AnalysisAdapterPlan;
	reviewResults(
		context: AnalysisContext,
		artifacts: readonly AnalysisArtifactEvidence[],
	): readonly AnalysisReviewCheck[];
	validateArtifacts?(input: AnalysisArtifactValidationInput): Promise<AnalysisArtifactValidation>;
	readonly numericalComparator?: AnalysisNumericalComparator;
	readonly reviewInstructions: string;
}
