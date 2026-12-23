import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { authorize, owns } from "../runtime/dispatch-access.js";
import {
	findLiveDispatch,
	listLiveDispatches,
	stopDispatch,
	waitForDispatch,
} from "../runtime/dispatch-coordinator.js";
import { DEFAULT_SYNC_STALL_MS, DEFAULT_SYNC_WAIT_CAP_MS } from "../runtime/sync-wait.js";
import { listHandoffs } from "../store/handoffs.js";
import { listRunRecords, readRunRecord } from "../store/runs.js";
import type { RunRecord } from "../types.js";
import { formatChildOutputWithProvenance, mergeTaint, type Provenance } from "../types-envelope.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

type Query = { attemptId?: string; runId?: string; dispatchId?: string; sessionId?: string };

function parseQuery(value: unknown): Query {
	const params = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	return {
		...(typeof params.attemptId === "string" ? { attemptId: params.attemptId } : {}),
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

export function statusDetails(record: RunRecord) {
	return {
		attemptId: record.attemptId,
		generation: record.generation,
		activitySeq: record.activitySeq,
		...(record.trustTier ? { trustTier: record.trustTier } : {}),
		tainted: record.tainted,
		taintSources: record.taintSources,
		runId: record.runId,
		dispatchId: record.dispatchId,
		sessionId: record.sessionId,
		sessionFile: record.sessionFile,
		...(record.batchId ? { batchId: record.batchId } : {}),
		...(record.batchSize !== undefined ? { batchSize: record.batchSize } : {}),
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

function toolResult(value: unknown, provenance?: Provenance) {
	const text = formatChildOutputWithProvenance(JSON.stringify(value, null, 2), provenance);
	return { content: [{ type: "text" as const, text }], details: value };
}

function requiredQuery(query: Query): Query {
	if (!query.runId && !query.dispatchId && !query.sessionId) {
		throw new Error("Provide runId, dispatchId, or sessionId.");
	}
	return query;
}

async function executeStatus(raw: unknown, ctx: ExtensionContext) {
	const query = parseQuery(raw);
	if (!query.runId && !query.dispatchId && !query.sessionId) {
		const owned = listLiveDispatches().filter((live) => owns(ctx, live.record));
		return toolResult(
			owned.map((live) => statusDetails(live.record)),
			mergeTaint(...owned.map((live) => live.record)),
		);
	}
	const record = resolveRecord(query);
	if (!record) throw new Error("No subagent run matched that query.");
	const authorized = authorize(ctx, record, query);
	return toolResult(statusDetails(authorized), authorized);
}

async function executeWait(raw: unknown, ctx: ExtensionContext, signal?: AbortSignal) {
	const params = (raw ?? {}) as Record<string, unknown>;
	const ids = Array.isArray(params.runIds)
		? params.runIds.filter((value): value is string => typeof value === "string")
		: typeof params.runId === "string"
			? [params.runId]
			: [];
	if (ids.length === 0) throw new Error("Provide runId or a non-empty runIds array.");
	const explicitWait =
		typeof params.waitMs === "number" && Number.isFinite(params.waitMs) ? params.waitMs : undefined;
	const maxWaitMs = Math.min(DEFAULT_SYNC_WAIT_CAP_MS, Math.max(0, explicitWait ?? DEFAULT_SYNC_WAIT_CAP_MS));
	const stallMs = Math.min(maxWaitMs, DEFAULT_SYNC_STALL_MS);
	const query = parseQuery(raw);
	const records = await Promise.all(
		ids.map(async (runId) => {
			const lookup = { ...query, runId };
			authorize(ctx, resolveRecord(lookup), lookup);
			return authorize(ctx, await waitForDispatch(lookup, maxWaitMs, { signal, maxWaitMs, stallMs }), lookup);
		}),
	);
	const settled = records.filter((record) => record !== undefined);
	return toolResult(settled.map(statusDetails), mergeTaint(...settled));
}

async function executeStop(raw: unknown, ctx: ExtensionContext) {
	const query = requiredQuery(parseQuery(raw));
	const live = findLiveDispatch(query);
	if (!live) throw new Error("No live child session matched that run.");
	authorize(ctx, live.record, query);
	await stopDispatch(live);
	return toolResult(statusDetails(live.record), live.record);
}

async function executeControl(raw: unknown, ctx: ExtensionContext, signal?: AbortSignal) {
	const params = (raw ?? {}) as Record<string, unknown>;
	const action = params.action;
	if (action === "status") return executeStatus(params, ctx);
	if (action === "wait") return executeWait(params, ctx, signal);
	if (action === "stop") return executeStop(params, ctx);
	throw new Error(`Unsupported subagent_control action: ${String(action)}`);
}

export function makeSubagentControlTool(_pi: ExtensionAPI): ToolDefinition {
	return {
		name: "subagent_control",
		label: "Bots · control",
		description:
			"Inspect (status), wait (up to 300s with heartbeat renewal), or cancel (stop) child bot runs. Do not sleep-poll.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				attemptId: { type: "string" },
				action: { type: "string", enum: ["status", "wait", "stop"] },
				runId: { type: "string" },
				runIds: { type: "array", items: { type: "string" } },
				dispatchId: { type: "string" },
				sessionId: { type: "string" },
				waitMs: { type: "integer", minimum: 0, maximum: 300_000 },
			},
			required: ["action"],
			additionalProperties: false,
		},
		execute: async (_id, raw, signal, _update, ctx) => executeControl(raw, ctx, signal),
	};
}

export function makeSubagentControlTools(pi: ExtensionAPI): ToolDefinition[] {
	return [makeSubagentControlTool(pi)];
}
