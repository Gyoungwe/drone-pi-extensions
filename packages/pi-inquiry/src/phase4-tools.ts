import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readExperimentLedger, summarizeExperimentLedger } from "./experiment-ledger.js";
import { readProvenanceGraph, traceBackwardFromClaim, traceForwardFromSource } from "./provenance-graph.js";
import { namespace } from "./tools.js";

const result = (value: unknown) => {
	const details = { v: 1, ...(value as Record<string, unknown>) };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
};

function resolveTrustedReadCwd(context: ExtensionToolContext | undefined): string {
	const trustChecker = (context as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
	if (typeof trustChecker === "function" && !trustChecker()) {
		throw new Error("Please trust this project before reading workspace inquiry records");
	}
	return typeof context?.cwd === "string" && context.cwd.trim() ? context.cwd : process.cwd();
}

function createExperimentLedgerReadTool(): ToolDefinition {
	return {
		name: "experiment_ledger_read",
		label: "Inquiry · experiment ledger read",
		description:
			"Read the compaction-resistant workspace experiment ledger (verified positives and do-not-rerun negative/failed routes). Works out of the box without external Vault setup.（查询实验尝试与阴性结果账本）",
		parameters: {
			type: "object",
			properties: {
				action: { enum: ["summary", "list", "negatives"] },
				hypothesisId: { type: "string" },
			},
			required: ["action"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
		namespace,
		exposure: "deferred",
		async execute(_id, params: { action: string; hypothesisId?: string }, _signal, _update, context) {
			const entries = await readExperimentLedger(resolveTrustedReadCwd(context));
			const summary = summarizeExperimentLedger(
				entries,
				params.hypothesisId ? { hypothesisId: params.hypothesisId } : {},
			);
			if (params.action === "list") {
				const filtered = params.hypothesisId
					? entries.filter((item) => item.hypothesisId === params.hypothesisId)
					: entries;
				return result({ action: "list", entries: filtered, totalAttempts: filtered.length });
			}
			if (params.action === "negatives") {
				return result({
					action: "negatives",
					doNotRerunNegatives: summary.doNotRerunNegatives,
					count: summary.doNotRerunNegatives.length,
				});
			}
			return result({ action: "summary", ...summary });
		},
	};
}

interface ProvenanceQueryParams {
	direction: string;
	claimId?: string;
	reportedStatistic?: string;
	doi?: string;
	pmid?: string;
	hypothesisId?: string;
	inquiryId?: string;
	nodeId?: string;
}

function createProvenanceGraphQueryTool(): ToolDefinition {
	return {
		name: "provenance_graph_query",
		label: "Inquiry · provenance graph query",
		description:
			"Bidirectionally query the unified 4-node provenance graph (literature <-> hypothesis/plan <-> analysis capsule <-> manuscript claim).（双向查询科研证据溯源图谱）",
		parameters: {
			type: "object",
			properties: {
				direction: { enum: ["backward", "forward", "snapshot"] },
				claimId: { type: "string" },
				reportedStatistic: { type: "string" },
				doi: { type: "string" },
				pmid: { type: "string" },
				hypothesisId: { type: "string" },
				inquiryId: { type: "string" },
				nodeId: { type: "string" },
			},
			required: ["direction"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
		namespace,
		exposure: "deferred",
		async execute(_id, params: ProvenanceQueryParams, _signal, _update, context) {
			const graph = await readProvenanceGraph(resolveTrustedReadCwd(context));
			if (params.direction === "snapshot") return result({ direction: "snapshot", ...graph });
			if (params.direction === "backward") {
				return result(
					traceBackwardFromClaim(graph, {
						claimId: params.claimId,
						reportedStatistic: params.reportedStatistic,
						nodeId: params.nodeId,
					}),
				);
			}
			return result(
				traceForwardFromSource(graph, {
					doi: params.doi,
					pmid: params.pmid,
					hypothesisId: params.hypothesisId,
					inquiryId: params.inquiryId,
					nodeId: params.nodeId,
				}),
			);
		},
	};
}

/** Read-only Phase 4 tools: experiment ledger summary/recovery and bidirectional provenance graph query. */
export function phase4ReadTools(): ToolDefinition[] {
	return [createExperimentLedgerReadTool(), createProvenanceGraphQueryTool()];
}
