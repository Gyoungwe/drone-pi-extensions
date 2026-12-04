import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { executeAnalysisRun } from "./analysis-run.js";
import { createAnalysisAdapterRegistry } from "./index.js";
import { ANALYSIS_DETAILS_VERSION, type PiAnalysisRegistrationOptions } from "./index.readonly.js";

/** Tools registered by the full (write/execution-delegating) Pi extension entry. */
export const ANALYSIS_RUN_TOOLS = ["analysis_run"] as const;

const analysisRunParameters = {
	type: "object",
	properties: {
		adapter: {
			oneOf: [
				{ type: "string", minLength: 1, maxLength: 128 },
				{
					type: "object",
					properties: { id: { type: "string" }, version: { type: "string" } },
					required: ["id", "version"],
				},
			],
		},
		id: { type: "string", minLength: 1, maxLength: 128 },
		question: { type: "string", minLength: 1, maxLength: 512 },
		assay: { type: "string", minLength: 1, maxLength: 128 },
		mode: { type: "string", enum: ["exploratory", "inferential"] },
		spec: { type: "object" },
		evidence: { type: "object" },
		inputs: {
			type: "object",
			properties: {
				countMatrix: { type: "string", minLength: 1, maxLength: 1024 },
				sampleDesign: { type: "string", minLength: 1, maxLength: 1024 },
			},
			required: ["countMatrix", "sampleDesign"],
		},
		contrast: {
			type: "object",
			properties: {
				conditionColumn: { type: "string", minLength: 1, maxLength: 128 },
				numerator: { type: "string", minLength: 1, maxLength: 128 },
				denominator: { type: "string", minLength: 1, maxLength: 128 },
			},
			required: ["numerator", "denominator"],
		},
		runDir: { type: "string", minLength: 1, maxLength: 1024 },
		host: { type: "string", minLength: 1, maxLength: 128 },
		kernelSessionId: { type: "string", minLength: 1, maxLength: 128 },
		environment: { type: "string", minLength: 1, maxLength: 512 },
	},
	required: ["id", "question", "assay", "mode", "spec", "evidence", "inputs", "contrast", "runDir"],
};

function result(details: Record<string, unknown>) {
	const versioned = { v: ANALYSIS_DETAILS_VERSION, ...details };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(versioned, null, 2) }],
		details: versioned,
	};
}

export function registerPiAnalysisRun(pi: ExtensionAPI, options: PiAnalysisRegistrationOptions = {}): void {
	const registry = options.registry ?? createAnalysisAdapterRegistry();
	const tool: ToolDefinition = {
		name: "analysis_run",
		label: "Analysis · run",
		description:
			"Run a readiness-gated analysis adapter (bulk-rnaseq@1.1.0) through pi-discovery logical kernels, validate required outputs, and capture evidence manifests/capsules.",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		namespace: {
			name: "domain.single-cell-omics",
			description:
				"Single-cell and transcriptomics analysis execution via discovery kernels and evidence capture.",
		},
		exposure: "deferred",
		parameters: analysisRunParameters,
		async execute(_id, params, signal, _update, ctx) {
			return result(await executeAnalysisRun(pi, registry, params, signal, ctx));
		},
	};
	pi.registerTool(tool);
}

export default registerPiAnalysisRun;
