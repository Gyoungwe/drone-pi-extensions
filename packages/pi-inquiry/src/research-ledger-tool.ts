import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type SessionLiteratureCache, verifyCitationSnippet } from "./citation-grounding.js";
import { researchLedgerParameters } from "./research-ledger-params.js";
import { createResearchLedgerReadTool, executeResearchLedgerRead } from "./research-ledger-readonly-tool.js";
import {
	type FindingCitation,
	isPlainObject,
	MAX_CLAIM_CHARS,
	MAX_SNIPPET_CHARS,
	MAX_STATEMENT_CHARS,
	type NullCheckRecord,
	RESEARCH_LEDGER_UPDATED_TOPIC,
	type ResearchFinding,
	type ResearchHypothesis,
	type ResearchLedger,
	validateBoundedText,
	validateFindingVerdictClass,
	validateHypothesisStatus,
	validateLedgerRelativePath,
	validateLedgerVerdict,
	validateOptionalBoundedText,
	validateOptionalSha256,
	validateRelativePathList,
} from "./research-ledger-schema.js";
import { mutateResearchLedger, nextLedgerId } from "./research-ledger-store.js";
import { namespace } from "./tools.js";

const READ_ACTIONS = new Set(["list", "summary"]);
const WRITE_ACTIONS = new Set([
	"add_hypothesis",
	"update_hypothesis",
	"record_finding",
	"record_null_check",
	"set_verdict",
]);
const MIN_NULL_PERMUTATIONS = 20;

const wrapResult = (value: Record<string, unknown>) => {
	const details = { v: 1, ...value };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
};

function resolveTrustedCwd(context: ExtensionToolContext | undefined, forWrite: boolean): string {
	const trustChecker = (context as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
	if (typeof trustChecker === "function" && !trustChecker()) {
		throw new Error(
			forWrite
				? "Please trust this project before writing to the workspace research ledger"
				: "Please trust this project before reading the workspace research ledger",
		);
	}
	return typeof context?.cwd === "string" && context.cwd.trim() ? context.cwd : process.cwd();
}

function readOptionalStringList(raw: unknown, label: string): readonly string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && item.trim().length > 0)) {
		throw new Error(`${label} must be an array of non-empty strings`);
	}
	return raw.map((item) => item.trim());
}

function updateAuditMeta(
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

function emitLedgerUpdated(pi: ExtensionAPI, ledger: ResearchLedger): void {
	pi.events.emit(RESEARCH_LEDGER_UPDATED_TOPIC, {
		v: 1,
		projectDir: ledger.projectDir,
		currentVerdict: ledger.currentVerdict,
		updatedAt: ledger.auditMeta.updatedAt,
	});
}

async function handleAddHypothesis(
	cwd: string,
	params: Record<string, unknown>,
	context: ExtensionToolContext | undefined,
): Promise<{ readonly ledger: ResearchLedger; readonly result: Record<string, unknown> }> {
	const statement = validateBoundedText(params.statement, "statement", MAX_STATEMENT_CHARS);
	const independentUnit = validateOptionalBoundedText(params.independentUnit, "independentUnit", 256);
	const planSha256 = validateOptionalSha256(params.planSha256, "planSha256");
	const experimentAttemptIds = readOptionalStringList(params.experimentAttemptIds, "experimentAttemptIds");
	const now = new Date().toISOString();
	return mutateResearchLedger(cwd, (current) => {
		const id = nextLedgerId(
			"H",
			current.hypotheses.map((h) => h.id),
		);
		const hypothesis: ResearchHypothesis = {
			id,
			statement,
			status: "pending",
			...(independentUnit ? { independentUnit } : {}),
			...(planSha256 ? { planSha256 } : {}),
			...(experimentAttemptIds ? { experimentAttemptIds } : {}),
			createdAt: now,
			updatedAt: now,
		};
		const ledger: ResearchLedger = {
			...current,
			hypotheses: [...current.hypotheses, hypothesis],
			auditMeta: updateAuditMeta(current, now, context),
		};
		return { ledger, result: { action: "add_hypothesis", hypothesis } };
	});
}

async function handleUpdateHypothesis(
	cwd: string,
	params: Record<string, unknown>,
	context: ExtensionToolContext | undefined,
): Promise<{ readonly ledger: ResearchLedger; readonly result: Record<string, unknown> }> {
	const id = validateBoundedText(params.hypothesisId ?? params.id, "hypothesisId", 32);
	const status = validateHypothesisStatus(params.status);
	const rejectionReason = validateOptionalBoundedText(params.rejectionReason, "rejectionReason", 500);
	if (status === "rejected" && !rejectionReason) {
		throw new Error('rejectionReason is required when updating a hypothesis to status="rejected"');
	}
	const independentUnit = validateOptionalBoundedText(params.independentUnit, "independentUnit", 256);
	const planSha256 = validateOptionalSha256(params.planSha256, "planSha256");
	const experimentAttemptIds = readOptionalStringList(params.experimentAttemptIds, "experimentAttemptIds");
	const now = new Date().toISOString();
	return mutateResearchLedger(cwd, (current) => {
		const idx = current.hypotheses.findIndex((h) => h.id === id);
		if (idx < 0) throw new Error(`Hypothesis not found: ${id}`);
		const existing = current.hypotheses[idx] as ResearchHypothesis;
		const updated: ResearchHypothesis = {
			...existing,
			status,
			...(independentUnit ? { independentUnit } : {}),
			...(rejectionReason ? { rejectionReason } : {}),
			...(planSha256 ? { planSha256 } : {}),
			...(experimentAttemptIds ? { experimentAttemptIds } : {}),
			updatedAt: now,
		};
		const hypotheses = current.hypotheses.map((h, i) => (i === idx ? updated : h));
		const ledger: ResearchLedger = {
			...current,
			hypotheses,
			auditMeta: updateAuditMeta(current, now, context),
		};
		return { ledger, result: { action: "update_hypothesis", hypothesis: updated } };
	});
}

async function handleRecordFinding(
	pi: ExtensionAPI,
	sessionCache: SessionLiteratureCache,
	cwd: string,
	params: Record<string, unknown>,
	context: ExtensionToolContext | undefined,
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
	const rawCitations = params.citations === undefined ? [] : params.citations;
	if (!Array.isArray(rawCitations)) throw new Error("citations must be an array of { refId, snippet }");
	const now = new Date().toISOString();
	const verifiedCitations: FindingCitation[] = [];
	for (const [idx, item] of rawCitations.entries()) {
		if (!isPlainObject(item)) throw new Error(`citations[${idx}] must be an object { refId, snippet }`);
		const refId = validateBoundedText(item.refId, `citations[${idx}].refId`, 256);
		const snippet = validateBoundedText(item.snippet, `citations[${idx}].snippet`, MAX_SNIPPET_CHARS);
		verifiedCitations.push(
			await verifyCitationSnippet({ refId, snippet, sessionCache, events: pi.events, now }),
		);
	}
	return mutateResearchLedger(cwd, (current) => {
		const id = nextLedgerId(
			"F",
			current.findings.map((f) => f.id),
		);
		const finding: ResearchFinding = {
			id,
			...(hypothesisId ? { hypothesisId } : {}),
			claim,
			verdictClass,
			...(statisticalSummary ? { statisticalSummary } : {}),
			...(scriptPaths ? { scriptPaths } : {}),
			...(figurePaths ? { figurePaths } : {}),
			citations: verifiedCitations,
			createdAt: now,
		};
		const ledger: ResearchLedger = {
			...current,
			findings: [...current.findings, finding],
			auditMeta: updateAuditMeta(current, now, context),
		};
		const warnings = verifiedCitations
			.filter((c) => c.validationStatus === "mismatch" || c.validationStatus === "unchecked")
			.map(
				(c) =>
					`${c.refId}: ${c.validationStatus}${c.overlapHint !== undefined ? ` (overlapHint=${c.overlapHint})` : ""}`,
			);
		return { ledger, result: { action: "record_finding", finding, citationWarnings: warnings } };
	});
}

async function handleRecordNullCheck(
	cwd: string,
	params: Record<string, unknown>,
	context: ExtensionToolContext | undefined,
): Promise<{ readonly ledger: ResearchLedger; readonly result: Record<string, unknown> }> {
	const independentUnit = validateBoundedText(params.independentUnit, "independentUnit", 256);
	const method = validateBoundedText(params.method, "method", 128);
	if (
		typeof params.permutations !== "number" ||
		!Number.isSafeInteger(params.permutations) ||
		params.permutations < 0
	) {
		throw new Error("permutations must be a non-negative integer");
	}
	if (typeof params.passed !== "boolean") throw new Error("passed must be a boolean");
	if (
		params.empiricalP !== undefined &&
		(typeof params.empiricalP !== "number" ||
			!Number.isFinite(params.empiricalP) ||
			params.empiricalP < 0 ||
			params.empiricalP > 1)
	) {
		throw new Error("empiricalP must be a finite number in [0, 1]");
	}
	const hypothesisId = validateOptionalBoundedText(params.hypothesisId, "hypothesisId", 32);
	const mdeSummary = validateOptionalBoundedText(params.mdeSummary, "mdeSummary", 500);
	const scriptPath =
		params.scriptPath !== undefined ? validateLedgerRelativePath(params.scriptPath, "scriptPath") : undefined;
	const now = new Date().toISOString();
	return mutateResearchLedger(cwd, (current) => {
		const id = nextLedgerId(
			"N",
			current.nullChecks.map((n) => n.id),
		);
		const nullCheck: NullCheckRecord = {
			id,
			...(hypothesisId ? { hypothesisId } : {}),
			independentUnit,
			method,
			permutations: params.permutations as number,
			...(typeof params.empiricalP === "number" ? { empiricalP: params.empiricalP } : {}),
			...(mdeSummary ? { mdeSummary } : {}),
			passed: params.passed as boolean,
			...(scriptPath ? { scriptPath } : {}),
			recordedAt: now,
		};
		const ledger: ResearchLedger = {
			...current,
			nullChecks: [...current.nullChecks, nullCheck],
			auditMeta: updateAuditMeta(current, now, context),
		};
		return { ledger, result: { action: "record_null_check", nullCheck } };
	});
}

async function handleSetVerdict(
	cwd: string,
	params: Record<string, unknown>,
	context: ExtensionToolContext | undefined,
): Promise<{ readonly ledger: ResearchLedger; readonly result: Record<string, unknown> }> {
	const currentVerdict = validateLedgerVerdict(params.currentVerdict ?? params.verdict);
	const verdictRationale = validateOptionalBoundedText(
		params.verdictRationale ?? params.rationale,
		"verdictRationale",
		800,
	);
	const linkedPlanId = validateOptionalBoundedText(params.linkedPlanId, "linkedPlanId", 128);
	const reviewHandoffId = validateOptionalBoundedText(params.reviewHandoffId, "reviewHandoffId", 128);
	const now = new Date().toISOString();
	return mutateResearchLedger(cwd, (current) => {
		const hasStrongNullCheck = current.nullChecks.some(
			(n) => n.passed === true && n.permutations >= MIN_NULL_PERMUTATIONS,
		);
		if (currentVerdict === "signal_detected" && !hasStrongNullCheck && !verdictRationale) {
			throw new Error(
				'Setting currentVerdict="signal_detected" without a passed null check (permutations >= 20) requires a non-empty verdictRationale explaining the statistical basis or waiver.',
			);
		}
		const ledger: ResearchLedger = {
			...current,
			currentVerdict,
			...(verdictRationale ? { verdictRationale } : {}),
			...(linkedPlanId ? { linkedPlanId } : {}),
			auditMeta: updateAuditMeta(current, now, context, reviewHandoffId),
		};
		return { ledger, result: { action: "set_verdict", currentVerdict, verdictRationale } };
	});
}

export interface CreateResearchLedgerToolOptions {
	readonly pi: ExtensionAPI;
	readonly sessionCache: SessionLiteratureCache;
	readonly readOnly?: boolean;
	readonly name?: string;
}

/** Converged deferred `research_ledger` tool (and read-only `research_ledger_read` variant). */
export function createResearchLedgerTool(options: CreateResearchLedgerToolOptions): ToolDefinition {
	if (options.readOnly) return createResearchLedgerReadTool(options.name);
	const toolName = options.name ?? "research_ledger";
	return {
		name: toolName,
		label: "Inquiry · research ledger",
		description:
			"Manage workspace hypotheses (H001..), findings with deterministic verbatim citation verification (F001..), null-first permutation checks (N001..), and top-level scientific verdict. 科研假说账本、发现记录、零假设检验、引用逐字核验。",
		parameters: researchLedgerParameters,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		namespace,
		exposure: "deferred",
		async execute(_id, rawParams: Record<string, unknown>, _signal, _update, context) {
			const params = isPlainObject(rawParams) ? rawParams : {};
			const action = typeof params.action === "string" ? params.action : "";
			if (READ_ACTIONS.has(action)) return executeResearchLedgerRead(action, context);
			if (!WRITE_ACTIONS.has(action)) throw new Error(`Unknown research_ledger action: ${action}`);
			const cwd = resolveTrustedCwd(context, true);
			const out =
				action === "add_hypothesis"
					? await handleAddHypothesis(cwd, params, context)
					: action === "update_hypothesis"
						? await handleUpdateHypothesis(cwd, params, context)
						: action === "record_finding"
							? await handleRecordFinding(options.pi, options.sessionCache, cwd, params, context)
							: action === "record_null_check"
								? await handleRecordNullCheck(cwd, params, context)
								: await handleSetVerdict(cwd, params, context);
			emitLedgerUpdated(options.pi, out.ledger);
			return wrapResult(out.result);
		},
	};
}
