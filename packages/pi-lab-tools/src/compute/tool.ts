import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { type ComputeRouteToolDetails, DATA_COMPUTE_NAMESPACE } from "../contracts.js";
import type { RnaseqIntentInput } from "./catalog.js";
import { planRnaseqExecution, preflightRnaseqExecution } from "./route.js";

const computeRouteParams = Type.Object({
	intent: Type.String({
		minLength: 1,
		maxLength: 400,
		description:
			"The user's research request. Use the user's wording; do not invent a command or shell script.",
	}),
	samplesheet: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 1024,
			description: "Approved samplesheet path, if already known.",
		}),
	),
	hostAlias: Type.Optional(
		Type.String({ minLength: 1, maxLength: 128, description: "Registered compute host alias." }),
	),
	profile: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	genome: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	strandedness: Type.Optional(
		Type.Union([Type.Literal("unstranded"), Type.Literal("forward"), Type.Literal("reverse")]),
	),
	remoteWorkDir: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	outdir: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	resources: Type.Optional(
		Type.Object(
			{
				cpus: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
				memoryBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
				wallTimeSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
			},
			{ additionalProperties: false },
		),
	),
	executionMode: Type.Optional(Type.Union([Type.Literal("fixture"), Type.Literal("production")])),
});

export function makeComputeRouteTool(): ToolDefinition<typeof computeRouteParams, ComputeRouteToolDetails> {
	return {
		name: "compute_route",
		label: "Plan compute route",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Translate a supported bulk RNA-seq request into a structured, reviewable execution route. Declaration-only: never opens SSH, runs commands, submits jobs, or approves a host.（规划转录组算力执行路径）",
		promptSnippet:
			"compute_route({intent, samplesheet?, hostAlias?, profile?, genome?, strandedness?, remoteWorkDir?, outdir?, resources?, executionMode?})",
		parameters: computeRouteParams,
		execute: async (_id, input): Promise<AgentToolResult<ComputeRouteToolDetails>> => {
			const request: RnaseqIntentInput = {
				intent: input.intent,
				...(input.samplesheet ? { samplesheet: input.samplesheet } : {}),
				...(input.hostAlias ? { hostAlias: input.hostAlias } : {}),
				...(input.profile ? { profile: input.profile } : {}),
				...(input.genome ? { genome: input.genome } : {}),
				...(input.strandedness ? { strandedness: input.strandedness } : {}),
				...(input.remoteWorkDir ? { remoteWorkDir: input.remoteWorkDir } : {}),
				...(input.outdir ? { outdir: input.outdir } : {}),
				...(input.resources ? { resources: input.resources } : {}),
				...(input.executionMode ? { executionMode: input.executionMode } : {}),
			};
			const preflight = preflightRnaseqExecution(request);
			if (!preflight.ok || !preflight.route || !preflight.binding || !preflight.workflowSpecSha256) {
				const details: ComputeRouteToolDetails = {
					v: 1,
					...(preflight.route ? { route: preflight.route } : {}),
					preflight: { ok: false, errors: preflight.errors, warnings: preflight.warnings },
				};
				return {
					content: [{ type: "text", text: `The compute route is not ready: ${preflight.errors.join("; ")}` }],
					details,
				};
			}
			const plan = planRnaseqExecution(request);
			const details: ComputeRouteToolDetails = {
				v: 1,
				route: preflight.route,
				plan: {
					workflowId: plan.workflowSpec.id,
					pipeline: plan.route.pipeline,
					workflowSpecSha256: preflight.workflowSpecSha256,
					hostAlias: plan.binding.hostAlias,
					executionMode: plan.binding.executionMode,
					resources: plan.job.resources,
				},
				preflight: { ok: true, errors: [], warnings: preflight.warnings },
			};
			return {
				content: [
					{
						type: "text",
						text: `Execution route prepared: ${plan.route.pipeline} ${plan.binding.revision} on ${plan.binding.hostAlias}, workflow hash ${preflight.workflowSpecSha256}. Host preflight and explicit approval are still required before execution.`,
					},
				],
				details,
			};
		},
	};
}
