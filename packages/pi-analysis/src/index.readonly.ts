import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type AnalysisAdapter, createAnalysisContext } from "./analysis-contract.js";
import { createAnalysisEvidencePlan } from "./evidence-plan.js";
import { createAnalysisAdapterRegistry } from "./index.js";
import { type AnalysisAdapterRegistry, adapterSnapshotSha256 } from "./registry.js";

/**
 * Pi extension entry (`pi.extensions`). Every tool here only evaluates its call parameters,
 * so the package ships just this read-only entry (docs/PI-EXTENSION-CONVENTIONS.md §5).
 * Execution, authorization, persistence and remote collection stay with the caller.
 */
export const ANALYSIS_TOOLS = [
	"analysis_list_adapters",
	"analysis_assess_readiness",
	"analysis_prepare_evidence",
] as const;

/** `details` contract version (README "Tool results"). */
export const ANALYSIS_DETAILS_VERSION = 1;

const shared = {
	annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
	namespace: {
		name: "domain.single-cell-omics",
		description:
			"Single-cell and transcriptomics analysis adapters and readiness gates; never executes workflows (差异表达/转录组/单细胞分析).",
		aliases: ["差异表达", "转录组", "单细胞", "omics", "rnaseq"],
	},
	exposure: "deferred",
} as const satisfies Partial<ToolDefinition>;

function result(details: object) {
	const versioned = { v: ANALYSIS_DETAILS_VERSION, ...details };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(versioned, null, 2) }],
		details: versioned,
	};
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 256): string {
	const normalized = String(value ?? "")
		.normalize("NFKC")
		.replaceAll(/\s+/g, " ")
		.trim();
	if (!normalized || normalized.length > max) throw new Error(`${label} must be a non-empty bounded string`);
	return normalized;
}

function mode(value: unknown): "exploratory" | "inferential" {
	if (value !== "exploratory" && value !== "inferential")
		throw new Error("mode must be exploratory or inferential");
	return value;
}

const planParameters = {
	type: "object",
	properties: {
		id: { type: "string", minLength: 1, maxLength: 128 },
		question: { type: "string", minLength: 1, maxLength: 512 },
		assay: { type: "string", minLength: 1, maxLength: 128 },
		mode: { type: "string", enum: ["exploratory", "inferential"] },
		adapter: {
			type: "object",
			properties: { id: { type: "string" }, version: { type: "string" } },
			required: ["id", "version"],
		},
		spec: { type: "object" },
		evidence: { type: "object" },
	},
	required: ["id", "question", "assay", "mode", "spec", "evidence"],
};

/** Resolve the adapter and build its immutable plan from validated call parameters. */
function buildPlan(registry: AnalysisAdapterRegistry, raw: unknown) {
	const params = record(raw, "params");
	const assay = text(params.assay, "assay");
	const requested = params.adapter === undefined ? undefined : record(params.adapter, "adapter");
	const identity = requested
		? { id: text(requested.id, "adapter.id"), version: text(requested.version, "adapter.version") }
		: undefined;
	const adapter: AnalysisAdapter = registry.resolve(assay, identity);
	const context = createAnalysisContext({
		id: text(params.id, "id", 128),
		question: text(params.question, "question", 512),
		assay,
		mode: mode(params.mode),
		adapter: adapter.identity,
	});
	return { adapter, context, plan: adapter.buildPlan(context, record(params.spec, "spec"), params.evidence) };
}

export interface PiAnalysisRegistrationOptions {
	readonly registry?: AnalysisAdapterRegistry;
}

function listAdaptersTool(registry: AnalysisAdapterRegistry): ToolDefinition {
	return {
		...shared,
		name: "analysis_list_adapters",
		label: "Analysis · list adapters",
		description:
			"List versioned analysis adapters and their declared inputs, outputs, capabilities and side effects.（列出组学分析适配器）",
		parameters: { type: "object", properties: {} },
		async execute() {
			return result({
				adapters: registry.list().map((adapter) => ({
					identity: adapter.identity,
					contract: adapter.contract,
					adapterSnapshotSha256: adapterSnapshotSha256(adapter),
				})),
			});
		},
	};
}

function assessReadinessTool(registry: AnalysisAdapterRegistry): ToolDefinition {
	return {
		...shared,
		name: "analysis_assess_readiness",
		label: "Analysis · assess readiness",
		description:
			"Resolve one versioned adapter and evaluate its scientific readiness gates without executing a workflow or writing files.（差异表达分析就绪评估）",
		parameters: planParameters,
		async execute(_id, params) {
			const { adapter, plan } = buildPlan(registry, params);
			return result({
				status: plan.assessment.ok ? "ready" : "blocked",
				adapter: adapter.identity,
				method: plan.method,
				requiredOutputs: plan.requiredOutputs,
				assessment: plan.assessment,
				adapterSnapshotSha256: plan.adapterSnapshotSha256,
				execution: "host-required",
			});
		},
	};
}

function prepareEvidenceTool(registry: AnalysisAdapterRegistry): ToolDefinition {
	return {
		...shared,
		name: "analysis_prepare_evidence",
		label: "Analysis · prepare evidence",
		description:
			"Prepare a versioned, read-only handoff for evidence capture by the caller without executing a workflow or writing files.（准备分析证据交接）",
		parameters: planParameters,
		async execute(_id, params) {
			const { context, plan } = buildPlan(registry, params);
			return result(createAnalysisEvidencePlan(context, plan));
		},
	};
}

export function registerPiAnalysis(pi: ExtensionAPI, options: PiAnalysisRegistrationOptions = {}): void {
	const registry = options.registry ?? createAnalysisAdapterRegistry();
	for (const tool of [listAdaptersTool, assessReadinessTool, prepareEvidenceTool])
		pi.registerTool(tool(registry));
}

export default registerPiAnalysis;
