import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	findLiveDispatch,
	listLiveDispatches,
	sendToDispatch,
	stopDispatch,
	waitForDispatch,
} from "../runtime/dispatch-coordinator.js";
import { listHandoffs } from "../store/handoffs.js";
import { listRunRecords, readRunRecord } from "../store/runs.js";
import type { RunRecord } from "../types.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

type Query = { runId?: string; dispatchId?: string; sessionId?: string };

function parseQuery(value: unknown): Query {
	const params = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	return {
		...(typeof params.runId === "string" ? { runId: params.runId } : {}),
		...(typeof params.dispatchId === "string" ? { dispatchId: params.dispatchId } : {}),
		...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
	};
}

function resolveRecord(query: Query): RunRecord | undefined {
	const live = findLiveDispatch(query);
	if (live) return live.record;
	if (query.runId) return readRunRecord(query.runId);
	return listRunRecords().find(
		(record) =>
			(query.dispatchId && record.dispatchId === query.dispatchId) ||
			(query.sessionId && record.sessionId === query.sessionId),
	);
}

function latestReceipt(runId: string) {
	const receipt = listHandoffs({ runId })[0];
	if (!receipt) return undefined;
	return {
		id: receipt.id,
		outcome: receipt.outcome,
		verdict: receipt.verdict,
		summary: receipt.summary,
		reportPath: receipt.reportPath,
		blockingReason: receipt.blockingReason,
		openQuestions: receipt.openQuestions,
	};
}

function statusDetails(record: RunRecord) {
	return {
		runId: record.runId,
		dispatchId: record.dispatchId,
		sessionId: record.sessionId,
		sessionFile: record.sessionFile,
		state: record.state,
		status: record.status,
		outcome: record.outcome,
		verdict: record.verdict,
		handoffId: record.handoffId,
		revision: record.revision,
		lastActivityAt: record.lastActivityAt,
		activeToolCall: record.activeToolCall,
		stalledSince: record.stalledSince,
		stepCount: record.stepCount,
		tokenUsage: record.tokenUsage,
		summary: record.summary,
		recentReceipt: latestReceipt(record.runId),
	};
}

function toolResult(value: unknown) {
	const text = JSON.stringify(value, null, 2);
	return { content: [{ type: "text" as const, text }], details: value };
}

function requiredQuery(query: Query): Query {
	if (!query.runId && !query.dispatchId && !query.sessionId) {
		throw new Error("Provide runId, dispatchId, or sessionId.");
	}
	return query;
}

async function executeSend(raw: unknown) {
	const params = (raw ?? {}) as Record<string, unknown>;
	const query = requiredQuery(parseQuery(params));
	const message = typeof params.message === "string" ? params.message.trim() : "";
	if (!message) throw new Error("message is required.");
	const live = findLiveDispatch(query);
	if (!live) throw new Error("No live child session matched that run.");
	const sender = params.sender === "user" ? "user" : "parent";
	const record = await sendToDispatch(live, message, sender);
	if (!record)
		throw new Error(`Run ${live.record.runId} is not accepting messages in state ${live.record.state}.`);
	return toolResult(statusDetails(record));
}

async function executeStatus(raw: unknown) {
	const query = parseQuery(raw);
	if (!query.runId && !query.dispatchId && !query.sessionId) {
		return toolResult(listLiveDispatches().map((live) => statusDetails(live.record)));
	}
	const record = resolveRecord(query);
	if (!record) throw new Error("No subagent run matched that query.");
	return toolResult(statusDetails(record));
}

async function executeWait(raw: unknown) {
	const params = (raw ?? {}) as Record<string, unknown>;
	const ids = Array.isArray(params.runIds)
		? params.runIds.filter((value): value is string => typeof value === "string")
		: typeof params.runId === "string"
			? [params.runId]
			: [];
	if (ids.length === 0) throw new Error("Provide runId or a non-empty runIds array.");
	const requested = typeof params.waitMs === "number" ? params.waitMs : 90_000;
	const waitMs = Math.min(90_000, Math.max(0, requested));
	const records = await Promise.all(ids.map((runId) => waitForDispatch({ runId }, waitMs)));
	return toolResult(records.filter((record) => record !== undefined).map(statusDetails));
}

async function executeStop(raw: unknown) {
	const query = requiredQuery(parseQuery(raw));
	const live = findLiveDispatch(query);
	if (!live) throw new Error("No live child session matched that run.");
	await stopDispatch(live);
	return toolResult(statusDetails(live.record));
}

function makeTool(
	name: string,
	label: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[],
	execute: (raw: unknown) => Promise<ReturnType<typeof toolResult>>,
): ToolDefinition {
	return {
		name,
		label,
		description,
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: name === "subagent_stop", openWorldHint: false },
		parameters: { type: "object", properties, required, additionalProperties: false },
		execute: async (_id, raw) => execute(raw),
	};
}

export function makeSubagentControlTools(_pi: ExtensionAPI): ToolDefinition[] {
	const identifiers = {
		runId: { type: "string" },
		dispatchId: { type: "string" },
		sessionId: { type: "string" },
	};
	return [
		makeTool(
			"subagent_send",
			"Bots · send",
			"Send a parent or user message to the same live child session.",
			{
				...identifiers,
				message: { type: "string" },
				sender: { type: "string", enum: ["parent", "user"] },
			},
			["message"],
			executeSend,
		),
		makeTool(
			"subagent_status",
			"Bots · status",
			"Read one child run or list live child runs. Do not poll with sleep.",
			identifiers,
			[],
			executeStatus,
		),
		makeTool(
			"subagent_wait",
			"Bots · wait",
			"Wait up to 90 seconds for a run to finish or request input; timeout does not stop it.",
			{
				runId: { type: "string" },
				runIds: { type: "array", items: { type: "string" } },
				waitMs: { type: "integer", minimum: 0, maximum: 90_000 },
			},
			[],
			executeWait,
		),
		makeTool(
			"subagent_stop",
			"Bots · stop",
			"Explicitly cancel a child run and save a cancelled receipt.",
			identifiers,
			[],
			executeStop,
		),
	];
}
