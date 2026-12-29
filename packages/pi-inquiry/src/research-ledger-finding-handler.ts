import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type SessionLiteratureCache, verifyCitationSnippet } from "./citation-grounding.js";
import { resolveEvidenceFourFacts, sanitizeAgentFindingFactsInput } from "./research-ledger-facts.js";
import { collectTrackedDigests } from "./research-ledger-freshness.js";
import {
	type ExecutionFactStatus,
	type FindingCitation,
	isPlainObject,
	MAX_CLAIM_CHARS,
	MAX_SNIPPET_CHARS,
	type ResearchFinding,
	type ResearchLedger,
	type TrackedFileRole,
	validateBoundedText,
	validateFindingVerdictClass,
	validateOptionalBoundedText,
	validateRelativePathList,
} from "./research-ledger-schema.js";
import { createFindingScopeStamp, setResearchScope } from "./research-ledger-scope.js";
import { mutateResearchLedger, nextLedgerId } from "./research-ledger-store.js";

export interface TurnExecutionBridge {
	getVerifiedExecutionStatus(scriptPaths?: readonly string[]): ExecutionFactStatus | undefined;
	markExplicitFindingRecorded(findingId: string): void;
}

export function updateAuditMeta(
	ledger: ResearchLedger,
	now: string,
	context?: ExtensionToolContext,
	reviewHandoffId?: string,
) {
	const sessionId = context?.sessionManager?.getSessionId?.();
	return {
		...ledger.auditMeta,
		updatedAt: now,
		...(sessionId ? { lastSessionId: sessionId } : {}),
		...(reviewHandoffId ? { reviewHandoffId } : {}),
	};
}

async function verifyFindingCitations(
	pi: ExtensionAPI,
	sessionCache: SessionLiteratureCache,
	rawCitations: unknown,
	now: string,
): Promise<readonly FindingCitation[]> {
	if (rawCitations === undefined) return [];
	if (!Array.isArray(rawCitations)) throw new Error("citations must be an array of { refId, snippet }");
	const out: FindingCitation[] = [];
	for (const [idx, item] of rawCitations.entries()) {
		if (!isPlainObject(item)) throw new Error(`citations[${idx}] must be an object { refId, snippet }`);
		const refId = validateBoundedText(item.refId, `citations[${idx}].refId`, 256);
		const snippet = validateBoundedText(item.snippet, `citations[${idx}].snippet`, MAX_SNIPPET_CHARS);
		out.push(await verifyCitationSnippet({ refId, snippet, sessionCache, events: pi.events, now }));
	}
	return out;
}

function formatCitationWarnings(citations: readonly FindingCitation[]): readonly string[] {
	return citations
		.filter((c) => c.validationStatus === "mismatch" || c.validationStatus === "unchecked")
		.map(
			(c) =>
				`${c.refId}: ${c.validationStatus}${c.overlapHint !== undefined ? ` (overlapHint=${c.overlapHint})` : ""}`,
		);
}

function buildPathEntries(
	inputPaths?: readonly string[],
	scriptPaths?: readonly string[],
	figurePaths?: readonly string[],
): ReadonlyArray<{ readonly path: string; readonly role: TrackedFileRole }> {
	return [
		...(inputPaths ?? []).map((path) => ({ path, role: "input_data" as const })),
		...(scriptPaths ?? []).map((path) => ({ path, role: "script" as const })),
		...(figurePaths ?? []).map((path) => ({ path, role: "figure" as const })),
	];
}

export async function handleRecordFinding(
	pi: ExtensionAPI,
	sessionCache: SessionLiteratureCache,
	cwd: string,
	params: Record<string, unknown>,
	context?: ExtensionToolContext,
	turnBridge?: TurnExecutionBridge,
): Promise<{ readonly ledger: ResearchLedger; readonly result: Record<string, unknown> }> {
	const claim = validateBoundedText(params.claim, "claim", MAX_CLAIM_CHARS);
	const verdictClass = validateFindingVerdictClass(params.verdictClass);
	const hypothesisId = validateOptionalBoundedText(params.hypothesisId, "hypothesisId", 32);
	const statisticalSummary = validateOptionalBoundedText(
		params.statisticalSummary,
		"statisticalSummary",
		500,
	);
	const scriptPaths = validateRelativePathList(params.scriptPaths, "scriptPaths");
	const figurePaths = validateRelativePathList(params.figurePaths, "figurePaths");
	const inputPaths = validateRelativePathList(params.inputPaths, "inputPaths");
	const now = new Date().toISOString();
	const verifiedCitations = await verifyFindingCitations(pi, sessionCache, params.citations, now);
	const pathEntries = buildPathEntries(inputPaths, scriptPaths, figurePaths);
	const { trackedFiles, fileFreshness } = await collectTrackedDigests(cwd, pathEntries, now);
	const verifiedExecution = turnBridge?.getVerifiedExecutionStatus(scriptPaths);
	const out = await mutateResearchLedger(cwd, (current) => {
		const hasPassedNull = current.nullChecks.some(
			(n) => n.passed === true && (!hypothesisId || !n.hypothesisId || n.hypothesisId === hypothesisId),
		);
		const { explanation, privilegeWarnings } = sanitizeAgentFindingFactsInput(params, hasPassedNull);
		const scopeStamp = createFindingScopeStamp(current.activeScope, now);
		const facts = resolveEvidenceFourFacts({
			...(verifiedExecution ? { verifiedExecution } : {}),
			fileFreshness,
			hasTrackedFiles: pathEntries.length > 0,
			nullChecks: current.nullChecks,
			...(hypothesisId ? { hypothesisId } : {}),
			explanation,
		});
		const finding: ResearchFinding = {
			id: nextLedgerId(
				"F",
				current.findings.map((f) => f.id),
			),
			...(hypothesisId ? { hypothesisId } : {}),
			claim,
			verdictClass,
			...(statisticalSummary ? { statisticalSummary } : {}),
			...(scriptPaths ? { scriptPaths } : {}),
			...(figurePaths ? { figurePaths } : {}),
			citations: verifiedCitations,
			createdAt: now,
			origin: "agent",
			...(trackedFiles.length > 0 ? { trackedFiles } : {}),
			...(scopeStamp ? { scopeStamp } : {}),
			facts,
		};
		return {
			ledger: {
				...current,
				schemaVersion: 2,
				findings: [...current.findings, finding],
				auditMeta: updateAuditMeta(current, now, context),
			},
			result: {
				action: "record_finding",
				finding,
				citationWarnings: formatCitationWarnings(verifiedCitations),
				...(privilegeWarnings.length > 0 ? { privilegeWarnings } : {}),
			},
		};
	});
	turnBridge?.markExplicitFindingRecorded((out.result.finding as ResearchFinding).id);
	return out;
}

export async function handleSetScope(
	cwd: string,
	params: Record<string, unknown>,
	context?: ExtensionToolContext,
): Promise<{ readonly ledger: ResearchLedger; readonly result: Record<string, unknown> }> {
	const now = new Date().toISOString();
	return mutateResearchLedger(cwd, async (current) => {
		const { ledger: scoped, activeScope } = await setResearchScope(cwd, current, {
			cohortLabel: params.cohortLabel,
			comparisonSpec: params.comparisonSpec,
			inclusionCriteria: params.inclusionCriteria,
			manifestPaths: params.manifestPaths,
			updatedReason: params.updatedReason,
			now,
		});
		return {
			ledger: { ...scoped, auditMeta: updateAuditMeta(scoped, now, context) },
			result: { action: "set_scope", activeScope },
		};
	});
}
