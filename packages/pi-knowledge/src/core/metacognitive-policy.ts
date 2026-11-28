/**
 * Deterministic publication checks for host-observed research claims.
 *
 * The host supplies this snapshot; the policy never executes a workflow or
 * infers scientific truth. It only compares the final draft with bounded,
 * current receipts and returns actionable, redacted diffs. A finding that
 * passes these structural checks is citable evidence of what was observed,
 * never a claim that the underlying science is true.
 */

import {
	checkArtifact,
	checkDiagnostics,
	checkFindingUses,
	checkMethodClaims,
	checkNumberClaims,
	citedPaths,
	collectFindings,
	type MetacognitiveCheckContext,
} from "./metacognitive-policy-checks.js";
import type {
	MetacognitiveArtifact,
	MetacognitiveEvaluation,
	MetacognitiveFailure,
	MetacognitiveSnapshot,
	MetacognitiveWarning,
} from "./metacognitive-policy-types.js";

export {
	type MetacognitiveArtifact,
	type MetacognitiveArtifactNumber,
	type MetacognitiveDiagnostic,
	type MetacognitiveEvaluation,
	type MetacognitiveEvidenceFinding,
	type MetacognitiveExecutedWorkflow,
	type MetacognitiveFailure,
	type MetacognitiveFailureCode,
	type MetacognitiveFinding,
	type MetacognitiveFindingUse,
	type MetacognitiveLabel,
	type MetacognitiveMethodClaim,
	type MetacognitiveNumberClaim,
	type MetacognitiveSnapshot,
	type MetacognitiveUseRole,
	type MetacognitiveWarning,
	SHA256,
} from "./metacognitive-policy-types.js";

/** Compare a final answer with host-observed reports, workflows and findings. */
export function evaluateMetacognitivePublication(answer: string, snapshot: unknown): MetacognitiveEvaluation {
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
		return { ok: true, failures: [], warnings: [], findings: [] };
	const input = snapshot as MetacognitiveSnapshot;
	if (input.enabled === false) return { ok: true, failures: [], warnings: [], findings: [] };
	const failures: MetacognitiveFailure[] = [];
	const warnings: MetacognitiveWarning[] = [];
	const citations = citedPaths(answer);
	const artifacts = new Map<string, MetacognitiveArtifact>();
	for (const artifact of Array.isArray(input.artifacts) ? input.artifacts : []) {
		if (artifact && typeof artifact.path === "string") {
			artifacts.set(artifact.path, artifact);
		}
	}
	const ctx: MetacognitiveCheckContext = {
		answer,
		citations,
		artifacts,
		checkedPaths: new Set<string>(),
		failures,
		warnings,
	};

	checkNumberClaims(ctx, input.numbers);
	for (const path of citations) {
		// Only snapshots explicitly provided by the host participate in the new gate.
		if (artifacts.has(path) && !ctx.checkedPaths.has(path)) checkArtifact(ctx, path, "citation");
	}
	checkMethodClaims(ctx, input.methods, input.executed);
	const { findingMap, findingEvidence } = collectFindings(ctx, input.findings);
	checkFindingUses(ctx, input.uses, findingMap);
	checkDiagnostics(ctx, input.diagnostics);

	return { ok: failures.length === 0, failures, warnings, findings: findingEvidence };
}
