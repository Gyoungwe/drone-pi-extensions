/**
 * Shared types for deterministic publication checks on host-observed research claims.
 */

export type MetacognitiveLabel = "exploratory" | "validation" | "validated" | "overturned" | "unstable";
export type MetacognitiveUseRole = "evidence" | "exploratory" | "validation" | "conclusion";

export interface MetacognitiveArtifactNumber {
	value: number | string;
	tolerance?: number;
}

export interface MetacognitiveArtifact {
	path: string;
	/** Inquiry lineage status; pending review is never publishable. */
	status?: "valid" | "superseded" | "cleanup-candidate" | "archived" | "pending-review";
	/** Hash recorded when the artifact was cited. */
	sha256?: string;
	/** Hash observed immediately before publication. */
	currentSha256?: string;
	/** Human confirmation metadata retained with a previously revoked artifact. */
	reviews?: readonly { decisionId: string; confirmedBy: "user"; confirmedAt: string }[];
	/** Reproducibility is advisory; a missing receipt never bypasses fail-closed checks. */
	reproducibility?: "reproducible" | "partial" | "not-reproducible";
	/** Optional bounded text/number index supplied by the host. */
	text?: string;
	numbers?: readonly MetacognitiveArtifactNumber[];
	/** Optional current-turn read receipt reference for source citations. */
	receiptId?: string;
}

export interface MetacognitiveNumberClaim {
	id?: string;
	value: number | string;
	/** Exact representation expected in the final answer (supports rounding). */
	rendered?: string;
	artifactPath: string;
	rounding?: { digits?: number; tolerance?: number };
}

export interface MetacognitiveExecutedWorkflow {
	workflows?: readonly string[];
	modules?: readonly string[];
	params?: Readonly<Record<string, unknown>>;
}

export interface MetacognitiveMethodClaim {
	id?: string;
	/** A bounded method sentence from the final answer. */
	description: string;
	workflow?: string;
	modules?: readonly string[];
	params?: Readonly<Record<string, unknown>>;
}

export interface MetacognitiveFinding {
	id: string;
	text: string;
	label: MetacognitiveLabel;
	citationPaths?: readonly string[];
}

export interface MetacognitiveFindingUse {
	findingId: string;
	role: MetacognitiveUseRole;
}

export interface MetacognitiveDiagnostic {
	id: string;
	reported: unknown;
	observed: unknown;
}

export interface MetacognitiveSnapshot {
	/** A host may turn this off for operational/setup turns. */
	enabled?: boolean;
	artifacts?: readonly MetacognitiveArtifact[];
	numbers?: readonly MetacognitiveNumberClaim[];
	executed?: MetacognitiveExecutedWorkflow;
	methods?: readonly MetacognitiveMethodClaim[];
	findings?: readonly MetacognitiveFinding[];
	uses?: readonly MetacognitiveFindingUse[];
	diagnostics?: readonly MetacognitiveDiagnostic[];
}

export type MetacognitiveFailureCode =
	| "report-number-unbound"
	| "artifact-checksum-stale"
	| "method-mismatch"
	| "finding-label-conflict"
	| "diagnostic-drift"
	| "artifact-pending-review"
	| "metacognition-invalid";

export interface MetacognitiveFailure {
	code: MetacognitiveFailureCode;
	subject: string;
	detail: string;
	path?: string;
}

export interface MetacognitiveEvidenceFinding {
	id: string;
	text: string;
	label: MetacognitiveLabel;
	citationPaths: string[];
}

export interface MetacognitiveWarning {
	code: "artifact-not-reproducible";
	subject: string;
	detail: string;
	path?: string;
}

export interface MetacognitiveEvaluation {
	ok: boolean;
	failures: MetacognitiveFailure[];
	warnings: MetacognitiveWarning[];
	/** Finding records are copied into the publication proof for citation. */
	findings: MetacognitiveEvidenceFinding[];
}

export const SHA256 = /^[a-f0-9]{64}$/i;
