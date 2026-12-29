import { isPlainObject } from "./research-ledger-schema.js";
import {
	type ArtifactFactStatus,
	type DomainCheckFactStatus,
	type EvidenceFourFacts,
	EXPLANATION_FACT_STATUSES,
	type ExecutionFactStatus,
	type ExplanationFactStatus,
	type FileFreshnessStatus,
	type NullCheckRecord,
	type ResearchLedgerVerdict,
} from "./research-ledger-types.js";

const EXPLANATION_SET = new Set<string>(EXPLANATION_FACT_STATUSES);

export interface AgentFindingSanitizeResult {
	readonly explanation: ExplanationFactStatus;
	readonly privilegeWarnings: readonly string[];
}

/**
 * Enforce privilege separation on agent tool input for `record_finding`.
 * Strips/rejects forged `humanReview`, `scopeWaiver`, `artifact: "verified"`,
 * unverified `domainCheck: "signal"`, and invalid `explanation` states.
 */
export function sanitizeAgentFindingFactsInput(
	params: Record<string, unknown>,
	hasPassedNullCheck: boolean,
): AgentFindingSanitizeResult {
	const privilegeWarnings: string[] = [];
	if ("humanReview" in params && params.humanReview !== undefined) {
		privilegeWarnings.push("Ignored privileged field 'humanReview' (human RPC only)");
	}
	if ("scopeWaiver" in params && params.scopeWaiver !== undefined) {
		privilegeWarnings.push("Ignored privileged field 'scopeWaiver' (human RPC only)");
	}
	const rawFacts = isPlainObject(params.facts) ? params.facts : undefined;
	if (rawFacts) {
		if ("artifact" in rawFacts && rawFacts.artifact !== undefined) {
			privilegeWarnings.push(
				`Ignored agent-supplied facts.artifact="${String(rawFacts.artifact)}" (derived from filesystem only)`,
			);
		}
		if ("execution" in rawFacts && rawFacts.execution === "passed") {
			privilegeWarnings.push(
				'Ignored agent-supplied facts.execution="passed" (requires verified turn execution evidence)',
			);
		}
		if (rawFacts.domainCheck === "signal" && !hasPassedNullCheck) {
			privilegeWarnings.push('Ignored agent-supplied facts.domainCheck="signal" without a passed null check');
		}
	}
	if (params.artifact !== undefined) {
		privilegeWarnings.push(
			`Ignored agent-supplied artifact="${String(params.artifact)}" (derived from filesystem only)`,
		);
	}
	if (params.domainCheck === "signal" && !hasPassedNullCheck) {
		privilegeWarnings.push('Ignored agent-supplied domainCheck="signal" without a passed null check');
	}

	const rawExplanation = params.explanation ?? rawFacts?.explanation;
	let explanation: ExplanationFactStatus = "draft";
	if (rawExplanation !== undefined) {
		if (typeof rawExplanation === "string" && EXPLANATION_SET.has(rawExplanation)) {
			explanation = rawExplanation as ExplanationFactStatus;
		} else {
			privilegeWarnings.push(
				`Rejected invalid explanation="${String(rawExplanation)}"; defaulted to "draft" (allowed: ${EXPLANATION_FACT_STATUSES.join(", ")})`,
			);
		}
	}
	return { explanation, privilegeWarnings };
}

/** Derive objective artifact status purely from real filesystem verification. */
export function deriveArtifactFactStatus(
	freshness: FileFreshnessStatus,
	hasTrackedFiles: boolean,
): ArtifactFactStatus {
	if (!hasTrackedFiles || freshness === "untracked") return "unverified";
	if (freshness === "missing_file") return "missing";
	if (freshness === "stale_file") return "stale";
	return "verified";
}

/** Derive objective domainCheck status from verified null checks & scientific verdict. */
export function deriveDomainCheckFactStatus(options: {
	readonly scientificVerdict?: ResearchLedgerVerdict;
	readonly nullChecks: readonly NullCheckRecord[];
	readonly hypothesisId?: string;
}): DomainCheckFactStatus {
	const matching = options.hypothesisId
		? options.nullChecks.filter((n) => n.hypothesisId === options.hypothesisId || !n.hypothesisId)
		: options.nullChecks;
	if (matching.some((n) => n.passed === false)) return "failed";
	if (options.scientificVerdict === "no_signal_detected") return "null_or_negative";
	if (matching.some((n) => n.passed === true)) return "signal";
	return "untested";
}

/** Resolve privilege-separated four-fact record for a finding. */
export function resolveEvidenceFourFacts(options: {
	readonly verifiedExecution?: ExecutionFactStatus;
	readonly fileFreshness: FileFreshnessStatus;
	readonly hasTrackedFiles: boolean;
	readonly scientificVerdict?: ResearchLedgerVerdict;
	readonly nullChecks: readonly NullCheckRecord[];
	readonly hypothesisId?: string;
	readonly explanation: ExplanationFactStatus;
}): EvidenceFourFacts {
	return {
		execution: options.verifiedExecution ?? "unknown",
		artifact: deriveArtifactFactStatus(options.fileFreshness, options.hasTrackedFiles),
		domainCheck: deriveDomainCheckFactStatus({
			...(options.scientificVerdict ? { scientificVerdict: options.scientificVerdict } : {}),
			nullChecks: options.nullChecks,
			...(options.hypothesisId ? { hypothesisId: options.hypothesisId } : {}),
		}),
		explanation: options.explanation,
	};
}

/** Format compact 4-fact summary for model context injection. */
export function formatCompactFactsSummary(facts: EvidenceFourFacts | undefined): string {
	if (!facts) return "";
	return `exec:${facts.execution} art:${facts.artifact} check:${facts.domainCheck} exp:${facts.explanation}`;
}
