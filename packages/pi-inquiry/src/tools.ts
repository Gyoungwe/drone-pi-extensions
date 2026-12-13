import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { HANDLES } from "./native-root.js";
import type { InquiryRuntime } from "./runtime.js";
import type { ReadInput, WriteInput } from "./runtime-schema.js";

/** Model-facing Inquiry tools. Host pipeline inputs (events, rerun completion) never appear here. */
export const namespace = {
	name: "domain.research-planning",
	description:
		"Research planning and workspace Inquiry ledger: questions, attempts, artifacts, findings, decisions and reruns (研究计划/实验账本/溯源图谱)",
	aliases: ["计划", "账本", "实验记录", "溯源", "inquiry", "ledger"],
};
type Run = (
	context: ExtensionToolContext,
	signal: AbortSignal | undefined,
	execute: (signal: AbortSignal) => Promise<unknown>,
) => Promise<unknown>;
const text = { type: "string" } as const;
const result = (value: unknown) => {
	const details = { v: 1, ...(value as Record<string, unknown>) };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
};
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export function readTool(runtime: InquiryRuntime, run: Run): ToolDefinition {
	return {
		name: "inquiry_read",
		label: "Inquiry · read",
		description:
			"Read this workspace's Inquiry ledger. status: binding and availability; snapshot, listDecisions, pendingReruns, cleanupDryRun; artifactProvenance (id); planPromotion (taskId, runId) before inquiry_promote_run; inspect: the SQLite file before binding. Records are asserted data, not execution proofs.（查询研究账本与决策状态）",
		parameters: {
			type: "object",
			properties: {
				action: {
					enum: [
						"status",
						"snapshot",
						"listDecisions",
						"pendingReruns",
						"cleanupDryRun",
						"artifactProvenance",
						"planPromotion",
						"inspect",
					],
				},
				id: text,
				taskId: text,
				runId: text,
			},
			required: ["action"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
		namespace,
		exposure: "deferred",
		async execute(
			_id,
			params: { action: string; id?: string; taskId?: string; runId?: string },
			signal,
			_update,
			context,
		) {
			const input = { action: params.action } as Record<string, unknown>;
			if (params.action === "inspect") input.root = HANDLES.binary;
			if (params.action === "artifactProvenance") input.id = required(params.id, "id");
			if (params.action === "planPromotion")
				Object.assign(input, {
					taskId: required(params.taskId, "taskId"),
					root: HANDLES.files,
					...(params.runId ? { runId: params.runId } : {}),
				});
			return result(await run(context, signal, () => runtime.read(input as ReadInput)));
		},
	};
}

function required(value: string | undefined, name: string): string {
	if (!value?.trim()) throw new Error(`${name} is required for this action`);
	return value;
}

const capitalized = (value: string) => `${value[0]?.toUpperCase()}${value.slice(1)}`;
const decisionActions: Record<string, WriteInput["action"]> = {
	revoke: "revokeDecision",
	confirm: "confirmDecision",
	review: "reviewDecisionArtifacts",
	associate: "associateDecisionArtifacts",
};

type WriteSpec = Omit<ToolDefinition, "execute" | "label" | "namespace" | "exposure"> & {
	input(params: Record<string, unknown>): WriteInput;
};
const inquiryRecordPayloadSchema = Type.Object(
	{
		id: Type.Optional(Type.String({ minLength: 1, description: "Stable unique record ID" })),
		schemaVersion: Type.Optional(
			Type.Integer({ minimum: 1, description: "Inquiry schema version (1 or 2)" }),
		),
		projectId: Type.Optional(Type.String({ minLength: 1, description: "Workspace project identifier" })),
		statement: Type.Optional(
			Type.String({ minLength: 1, description: "Claim or question statement (for finding/question)" }),
		),
		summary: Type.Optional(Type.String({ minLength: 1, description: "Decision summary (for decision)" })),
		kind: Type.Optional(
			Type.String({ description: "Subtype for question (question/hypothesis/anomaly) or decision kind" }),
		),
		path: Type.Optional(Type.String({ description: "Artifact file path (for artifact)" })),
		bytes: Type.Optional(Type.Integer({ minimum: 0, description: "Artifact file size in bytes" })),
		sha256: Type.Optional(Type.String({ description: "64-hex SHA-256 digest (for artifact)" })),
		location: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("remote")])),
		purpose: Type.Optional(
			Type.Union([
				Type.Literal("input"),
				Type.Literal("draft"),
				Type.Literal("intermediate"),
				Type.Literal("deliverable"),
				Type.Literal("evidence"),
			]),
		),
		status: Type.Optional(Type.String({ description: "Record lifecycle status" })),
		parentIds: Type.Optional(Type.Array(Type.String(), { description: "Parent artifact IDs for lineage" })),
		artifactIds: Type.Optional(
			Type.Array(Type.String(), { description: "Linked evidence artifact IDs (for finding/attempt)" }),
		),
		hypothesisIds: Type.Optional(
			Type.Array(Type.String(), { description: "Linked hypothesis/question IDs (for finding/attempt)" }),
		),
		conditions: Type.Optional(Type.Array(Type.String(), { description: "Experimental conditions" })),
		label: Type.Optional(Type.Union([Type.Literal("exploratory"), Type.Literal("confirmatory")])),
		reviewStatus: Type.Optional(
			Type.Union([Type.Literal("unreviewed"), Type.Literal("reviewed"), Type.Literal("rejected")]),
		),
		outcome: Type.Optional(
			Type.Union([
				Type.Literal("running"),
				Type.Literal("succeeded"),
				Type.Literal("failed"),
				Type.Literal("blocked"),
				Type.Literal("unknown"),
			]),
		),
		resultSummary: Type.Optional(Type.String({ description: "Brief outcome summary (for attempt)" })),
		basis: Type.Optional(Type.Array(Type.String(), { description: "Decision basis references" })),
		affectedArtifactIds: Type.Optional(
			Type.Array(Type.String(), { description: "Artifact IDs affected by a decision" }),
		),
		createdAt: Type.Optional(Type.String({ description: "ISO-8601 creation timestamp" })),
		updatedAt: Type.Optional(Type.String({ description: "ISO-8601 update timestamp" })),
	},
	{
		additionalProperties: true,
		description:
			"Structured ledger record matching the selected kind (artifact, finding, question, attempt, or decision).",
	},
);

export const inquiryRecordParameters = Type.Object(
	{
		kind: Type.Union(
			[
				Type.Literal("artifact"),
				Type.Literal("finding"),
				Type.Literal("question"),
				Type.Literal("attempt"),
				Type.Literal("decision"),
			],
			{ description: "Ledger entry kind to record" },
		),
		record: inquiryRecordPayloadSchema,
	},
	{ additionalProperties: true },
);

const specs: WriteSpec[] = [
	{
		name: "inquiry_bind",
		description:
			"Bind this workspace's Inquiry ledger (<project>/.pi/pi-inquiry, or the pi-inquiry.dir setting) and take the single-writer lease. Existing SQLite data needs acknowledgeExistingData: true.（绑定工作区研究账本）",
		parameters: {
			type: "object",
			properties: { acknowledgeExistingData: { type: "boolean" } },
			required: ["acknowledgeExistingData"],
		},
		annotations: write,
		input: (params) => ({
			action: "bind",
			root: HANDLES.binary,
			metadataRoot: HANDLES.json,
			acknowledgeExistingData: params.acknowledgeExistingData === true,
		}),
	},
	{
		name: "inquiry_record",
		description:
			"Record one ledger entry (artifact, finding, question, attempt or decision; schema in the pi-inquiry README). Asserted data, not host provenance.（记录研究发现与假设条目）",
		parameters: inquiryRecordParameters,
		annotations: write,
		input: (params) =>
			({
				action: `record${capitalized(String(params.kind))}`,
				record: params.record as Record<string, unknown>,
			}) as WriteInput,
	},
	{
		name: "inquiry_decision",
		description:
			"Change a recorded decision: revoke, confirm or review (each with a reason), or associate artifactIds.（确认或撤销研究决策）",
		parameters: {
			type: "object",
			properties: {
				action: { enum: ["revoke", "confirm", "review", "associate"] },
				id: text,
				reason: text,
				artifactIds: { type: "array", items: text },
			},
			required: ["action", "id"],
		},
		annotations: write,
		input: (params) => {
			const action = decisionActions[String(params.action)];
			if (!action) throw new Error("Unknown decision action");
			const id = required(params.id as string | undefined, "id");
			if (action === "associateDecisionArtifacts")
				return { action, id, artifactIds: (params.artifactIds as string[] | undefined) ?? [] };
			return { action, id, reason: required(params.reason as string | undefined, "reason") } as WriteInput;
		},
	},
	{
		name: "inquiry_rerun",
		description:
			"Rerun a reproducible artifact (submit, by artifact id) or collect a submitted rerun (collect, by rerun id). Needs the harness compute tool; plain Pi reports it unavailable.（重跑可复现分析产物）",
		parameters: {
			type: "object",
			properties: { action: { enum: ["submit", "collect"] }, id: text },
			required: ["action", "id"],
		},
		annotations: { ...write, openWorldHint: true },
		input: (params) => ({
			action: params.action === "collect" ? "collectRerun" : "rerunArtifact",
			id: required(params.id as string | undefined, "id"),
		}),
	},
	{
		name: "inquiry_promote_run",
		description:
			"Move a finished task run's deliverables into results/ and update results/index.json, exactly as reviewed with inquiry_read planPromotion (pass its planSha256).（归档实验结果到交付目录）",
		parameters: {
			type: "object",
			properties: { taskId: text, runId: text, planSha256: text },
			required: ["taskId", "planSha256"],
		},
		annotations: write,
		input: (params) => ({
			action: "promoteRun",
			taskId: required(params.taskId as string | undefined, "taskId"),
			root: HANDLES.files,
			planSha256: required(params.planSha256 as string | undefined, "planSha256"),
			...(params.runId ? { runId: String(params.runId) } : {}),
		}),
	},
	{
		name: "inquiry_recover",
		description:
			"Recover the ledger file: reconcile an interrupted write by SHA, or restoreOriginal to put back the bytes found at binding time.（恢复损坏的研究账本）",
		parameters: {
			type: "object",
			properties: { action: { enum: ["reconcile", "restoreOriginal"] } },
			required: ["action"],
		},
		annotations: { ...write, destructiveHint: true },
		input: (params) => ({ action: params.action === "restoreOriginal" ? "restoreOriginal" : "reconcile" }),
	},
];

export function writeTools(runtime: InquiryRuntime, run: Run): ToolDefinition[] {
	return specs.map(({ input, ...spec }) => ({
		...spec,
		label: `Inquiry · ${spec.name.slice("inquiry_".length).replaceAll("_", " ")}`,
		namespace,
		exposure: "deferred",
		async execute(_id, params: Record<string, unknown>, signal, _update, context) {
			const request = input(params);
			return result(await run(context, signal, (callSignal) => runtime.write(request, callSignal)));
		},
	}));
}
