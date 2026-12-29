import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SessionLiteratureCache } from "./citation-grounding.js";
import {
	handleRecordFinding,
	handleSetScope,
	type TurnExecutionBridge,
	updateAuditMeta,
} from "./research-ledger-finding-handler.js";
import { evaluateLedgerFreshness } from "./research-ledger-freshness.js";
import { researchLedgerParameters } from "./research-ledger-params.js";
import { createResearchLedgerReadTool, executeResearchLedgerRead } from "./research-ledger-readonly-tool.js";
import {
	isPlainObject,
	MAX_STATEMENT_CHARS,
	type NullCheckRecord,
	RESEARCH_LEDGER_UPDATED_TOPIC,
	type ResearchHypothesis,
	type ResearchLedger,
	validateBoundedText,
	validateHypothesisStatus,
	validateLedgerRelativePath,
	validateLedgerVerdict,
	validateOptionalBoundedText,
	validateOptionalSha256,
} from "./research-ledger-schema.js";
import { mutateResearchLedger, nextLedgerId } from "./research-ledger-store.js";
import { namespace } from "./tools.js";

export type { TurnExecutionBridge } from "./research-ledger-finding-handler.js";

const READ_ACTIONS = new Set(["list", "summary"]);
const WRITE_ACTIONS = new Set([
	"add_hypothesis",
	"update_hypothesis",
	"record_finding",
	"record_null_check",
	"set_verdict",
	"set_scope",
]);
const MIN_NULL_PERMUTATIONS = 20;

type ToolMutationResult = Promise<{
	readonly ledger: ResearchLedger;
	readonly result: Record<string, unknown>;
}>;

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
	context?: ExtensionToolContext,
): ToolMutationResult {
	const statement = validateBoundedText(params.statement, "statement", MAX_STATEMENT_CHARS);
	const independentUnit = validateOptionalBoundedText(params.independentUnit, "independentUnit", 256);
	const planSha256 = validateOptionalSha256(params.planSha256, "planSha256");
	const experimentAttemptIds = readOptionalStringList(params.experimentAttemptIds, "experimentAttemptIds");
	const now = new Date().toISOString();
	return mutateResearchLedger(cwd, (current) => {
		const hypothesis: ResearchHypothesis = {
			id: nextLedgerId(
				"H",
				current.hypotheses.map((h) => h.id),
			),
			statement,
			status: "pending",
			...(independentUnit ? { independentUnit } : {}),
			...(planSha256 ? { planSha256 } : {}),
			...(experimentAttemptIds ? { experimentAttemptIds } : {}),
			createdAt: now,
			updatedAt: now,
		};
		return {
			ledger: {
				...current,
				schemaVersion: 2,
				hypotheses: [...current.hypotheses, hypothesis],
				auditMeta: updateAuditMeta(current, now, context),
			},
			result: { action: "add_hypothesis", hypothesis },
		};
	});
}

async function handleUpdateHypothesis(
	cwd: string,
	params: Record<string, unknown>,
	context?: ExtensionToolContext,
): ToolMutationResult {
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
		return {
			ledger: {
				...current,
				schemaVersion: 2,
				hypotheses: current.hypotheses.map((h, i) => (i === idx ? updated : h)),
				auditMeta: updateAuditMeta(current, now, context),
			},
			result: { action: "update_hypothesis", hypothesis: updated },
		};
	});
}

async function handleRecordNullCheck(
	cwd: string,
	params: Record<string, unknown>,
	context?: ExtensionToolContext,
): ToolMutationResult {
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
		const nullCheck: NullCheckRecord = {
			id: nextLedgerId(
				"N",
				current.nullChecks.map((n) => n.id),
			),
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
		return {
			ledger: {
				...current,
				schemaVersion: 2,
				nullChecks: [...current.nullChecks, nullCheck],
				auditMeta: updateAuditMeta(current, now, context),
			},
			result: { action: "record_null_check", nullCheck },
		};
	});
}

async function handleSetVerdict(
	cwd: string,
	params: Record<string, unknown>,
	context?: ExtensionToolContext,
): ToolMutationResult {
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
		return {
			ledger: {
				...current,
				schemaVersion: 2,
				currentVerdict,
				...(verdictRationale ? { verdictRationale } : {}),
				...(linkedPlanId ? { linkedPlanId } : {}),
				auditMeta: updateAuditMeta(current, now, context, reviewHandoffId),
			},
			result: { action: "set_verdict", currentVerdict, verdictRationale },
		};
	});
}

export interface CreateResearchLedgerToolOptions {
	readonly pi: ExtensionAPI;
	readonly sessionCache: SessionLiteratureCache;
	readonly readOnly?: boolean;
	readonly name?: string;
	readonly turnBridge?: TurnExecutionBridge;
}

/** Converged deferred `research_ledger` tool (and read-only `research_ledger_read` variant). */
export function createResearchLedgerTool(options: CreateResearchLedgerToolOptions): ToolDefinition {
	if (options.readOnly) return createResearchLedgerReadTool(options.name);
	const toolName = options.name ?? "research_ledger";
	return {
		name: toolName,
		label: "Inquiry · research ledger",
		description:
			"Manage workspace hypotheses (H001..), findings with verbatim citation & file freshness tracking (F001..), null-first permutation checks (N001..), active research scope (set_scope), and top-level scientific verdict. 科研假说账本、发现记录、口径管理、零假设检验、引用逐字核验。",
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
							? await handleRecordFinding(
									options.pi,
									options.sessionCache,
									cwd,
									params,
									context,
									options.turnBridge,
								)
							: action === "record_null_check"
								? await handleRecordNullCheck(cwd, params, context)
								: action === "set_scope"
									? await handleSetScope(cwd, params, context)
									: await handleSetVerdict(cwd, params, context);
			emitLedgerUpdated(options.pi, out.ledger);
			const freshness = await evaluateLedgerFreshness(cwd, out.ledger);
			return wrapResult({ ...out.result, driftWarnings: freshness.driftWarnings });
		},
	};
}
