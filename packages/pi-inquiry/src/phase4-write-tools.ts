import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { EXPERIMENT_OUTCOMES } from "./experiment-ledger.js";
import { recordExperimentAttempt, recordProvenanceGraphItems } from "./phase4-store.js";
import { PROVENANCE_RELATIONS } from "./provenance-graph.js";
import { namespace } from "./tools.js";

const result = (value: unknown) => {
	const details = { v: 1, ...(value as Record<string, unknown>) };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
};

function assertTrustedWorkspace(context: ExtensionToolContext | undefined): string {
	const trustChecker = (context as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
	if (typeof trustChecker === "function" && !trustChecker()) {
		throw new Error("Please trust this project before writing to the workspace inquiry ledger");
	}
	return typeof context?.cwd === "string" && context.cwd.trim() ? context.cwd : process.cwd();
}

/** Write-capable Phase 4 tools: persist experiment attempts and unified provenance graph links. */
export function phase4WriteTools(): ToolDefinition[] {
	return [
		{
			name: "experiment_ledger_record",
			label: "Inquiry · experiment ledger record",
			description:
				"Explicitly record a hypothesis-experiment attempt into the workspace JSONL ledger. Distinguish outcome='negative' (scientific negative/null result) from outcome='failed' (runtime/environment error); never guess or fabricate provenance.（显式记录假设实验结果：区分科学阴性结果 negative 与运行故障 failed）",
			parameters: {
				type: "object",
				properties: {
					attemptId: { type: "string" },
					hypothesisId: { type: "string" },
					parentAttemptId: { type: "string" },
					inputDatasetDigest: { type: "string" },
					parametersDiff: {},
					planSha256: { type: "string" },
					keyMetrics: { type: "object" },
					outcome: {
						enum: [...EXPERIMENT_OUTCOMES],
						description:
							"positive=supported hypothesis, negative=scientific negative/null result, inconclusive=insufficient evidence, failed=runtime or environment execution error (not a scientific negative result).",
					},
					negativeFindingNote: { type: "string" },
					failureReason: { type: "string" },
				},
				required: ["hypothesisId", "inputDatasetDigest", "outcome"],
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
			namespace,
			exposure: "deferred",
			async execute(_id, params: Record<string, unknown>, _signal, _update, context) {
				const cwd = assertTrustedWorkspace(context);
				return result(await recordExperimentAttempt(cwd, params));
			},
		},
		{
			name: "provenance_graph_record",
			label: "Inquiry · provenance graph record",
			description:
				"Record literature, hypothesis/plan, analysis capsule, and manuscript claim nodes with directed edges in the workspace unified provenance graph.（写入文献与论文结论溯源边）",
			parameters: {
				type: "object",
				properties: {
					nodes: { type: "array", items: { type: "object" } },
					edges: {
						type: "array",
						items: {
							type: "object",
							properties: {
								from: { type: "string" },
								to: { type: "string" },
								relation: { enum: [...PROVENANCE_RELATIONS] },
							},
							required: ["from", "to", "relation"],
						},
					},
				},
			},
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
			namespace,
			exposure: "deferred",
			async execute(_id, params: { nodes?: unknown[]; edges?: unknown[] }, _signal, _update, context) {
				const cwd = assertTrustedWorkspace(context);
				return result(await recordProvenanceGraphItems(cwd, params));
			},
		},
	];
}
