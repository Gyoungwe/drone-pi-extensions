import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { evaluateLedgerFreshness } from "./research-ledger-freshness.js";
import {
	createEmptyResearchLedger,
	formatResearchLedgerContext,
	readResearchLedger,
} from "./research-ledger-read.js";
import { isPlainObject } from "./research-ledger-schema.js";
import { namespace } from "./tools.js";

const READ_ACTIONS = new Set(["list", "summary"]);

function wrapReadResult(value: Record<string, unknown>) {
	const details = { v: 1, ...value };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

function resolveReadCwd(context: ExtensionToolContext | undefined): string {
	const trustChecker = (context as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
	if (typeof trustChecker === "function" && !trustChecker()) {
		throw new Error("Please trust this project before reading the workspace research ledger");
	}
	return typeof context?.cwd === "string" && context.cwd.trim() ? context.cwd : process.cwd();
}

export async function executeResearchLedgerRead(action: string, context: ExtensionToolContext | undefined) {
	const cwd = resolveReadCwd(context);
	const ledger = await readResearchLedger(cwd);
	const freshness = await evaluateLedgerFreshness(cwd, ledger);
	if (action === "list") {
		return wrapReadResult({
			action: "list",
			exists: Boolean(ledger),
			ledger: ledger ?? createEmptyResearchLedger(cwd),
			freshnessByFindingId: freshness.freshnessByFindingId,
			humanReviewValidityByFindingId: freshness.humanReviewValidityByFindingId,
			pendingScopeChange: freshness.pendingScopeChange,
			driftWarnings: freshness.driftWarnings,
		});
	}
	return wrapReadResult({
		action: "summary",
		exists: Boolean(ledger),
		currentVerdict: ledger?.currentVerdict ?? "not_tested",
		activeScope: ledger?.activeScope ?? null,
		counts: {
			hypotheses: ledger?.hypotheses.length ?? 0,
			rejected: ledger?.hypotheses.filter((h) => h.status === "rejected").length ?? 0,
			findings: ledger?.findings.length ?? 0,
			nullChecks: ledger?.nullChecks.length ?? 0,
		},
		pendingScopeChange: freshness.pendingScopeChange,
		driftWarnings: freshness.driftWarnings,
		contextSummary: formatResearchLedgerContext(ledger, 1200, freshness),
	});
}

/** Pure read-only deferred tool for `index.readonly.ts` (imports zero write/lock APIs). */
export function createResearchLedgerReadTool(name = "research_ledger_read"): ToolDefinition {
	return {
		name,
		label: "Inquiry · research ledger read",
		description:
			"Read-only access to the workspace hypothesis-finding-citation research ledger (list, summary). Write actions are rejected. 科研假说账本只读查询、发现记录、零假设检验、引用逐字核验。",
		parameters: {
			type: "object",
			properties: { action: { type: "string", enum: ["list", "summary"] } },
			required: ["action"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
		namespace,
		exposure: "deferred",
		async execute(_id, rawParams: Record<string, unknown>, _signal, _update, context) {
			const params = isPlainObject(rawParams) ? rawParams : {};
			const action = typeof params.action === "string" ? params.action : "";
			if (!READ_ACTIONS.has(action)) {
				throw new Error(`${name} is read-only; action "${action}" is not permitted`);
			}
			return executeResearchLedgerRead(action, context);
		},
	};
}
