import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	type AskDraft,
	closeItem,
	noteItem,
	openItem,
	readItem,
	readItems,
	updateItem,
} from "../store/items.js";
import type { ItemRecord, ItemStatus } from "../types.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

function formatItemSummary(item: ItemRecord): string {
	const openAsks = item.asks.filter((a) => !a.answer).length;
	const parts = [`${item.id} [v${item.version}] (${item.status}) ${item.title}`];
	if (item.waitingOn) parts.push(`waitingOn="${item.waitingOn}"`);
	if (openAsks > 0) parts.push(`openAsks=${openAsks}`);
	return parts.join(" · ");
}

function parseAskDrafts(raw: unknown): AskDraft[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: AskDraft[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		if (typeof rec.question !== "string" || !rec.question.trim()) continue;
		const options = Array.isArray(rec.options)
			? rec.options.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			: undefined;
		out.push({
			...(typeof rec.id === "string" && rec.id.trim() ? { id: rec.id.trim() } : {}),
			question: rec.question.trim(),
			...(options && options.length > 0 ? { options } : {}),
			...(typeof rec.recommended === "number" ? { recommended: rec.recommended } : {}),
		});
	}
	return out;
}

function toStringArray(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

export function makeItemOpenTool(): ToolDefinition {
	return {
		name: "item_open",
		label: "Bots · item open",
		description: "Open a new persistent research item in the items ledger.（新建研究待办事项）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				title: { type: "string" },
				doneMeans: { type: "string" },
				projectId: { type: "string" },
				description: { type: "string" },
				linkedSessions: { type: "array", items: { type: "string" } },
				linkedRuns: { type: "array", items: { type: "string" } },
			},
			required: ["title", "doneMeans"],
			additionalProperties: false,
		},
		execute: async (_id, rawParams) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			const item = openItem({
				title: typeof params.title === "string" ? params.title : "",
				doneMeans: typeof params.doneMeans === "string" ? params.doneMeans : "",
				projectId: typeof params.projectId === "string" ? params.projectId : undefined,
				description: typeof params.description === "string" ? params.description : undefined,
				linkedSessions: toStringArray(params.linkedSessions),
				linkedRuns: toStringArray(params.linkedRuns),
			});
			return {
				content: [{ type: "text", text: `Opened item ${formatItemSummary(item)}` }],
				details: { v: 1, item },
			};
		},
	};
}

export function makeItemUpdateTool(): ToolDefinition {
	return {
		name: "item_update",
		label: "Bots · item update",
		description:
			"Update an existing research item with optimistic locking (expectedVersion must match current version).（更新研究待办事项状态）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				id: { type: "string" },
				expectedVersion: { type: "integer", minimum: 1 },
				status: { type: "string", enum: ["in_progress", "waiting", "needs_you", "done", "cancelled"] },
				waitingOn: { type: "string" },
				asks: { type: "array", items: { type: "object" } },
				comment: { type: "string" },
				linkSession: { type: "string" },
				linkRun: { type: "string" },
				linkHandoff: { type: "string" },
				linkArtifact: { type: "string" },
			},
			required: ["id", "expectedVersion"],
			additionalProperties: false,
		},
		execute: async (_id, rawParams) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			if (typeof params.id !== "string" || typeof params.expectedVersion !== "number") {
				throw new Error("item_update requires id and expectedVersion.");
			}
			const item = updateItem({
				id: params.id,
				expectedVersion: params.expectedVersion,
				status: typeof params.status === "string" ? (params.status as ItemStatus) : undefined,
				waitingOn: typeof params.waitingOn === "string" ? params.waitingOn : undefined,
				asks: parseAskDrafts(params.asks),
				comment: typeof params.comment === "string" ? params.comment : undefined,
				linkSession: typeof params.linkSession === "string" ? params.linkSession : undefined,
				linkRun: typeof params.linkRun === "string" ? params.linkRun : undefined,
				linkHandoff: typeof params.linkHandoff === "string" ? params.linkHandoff : undefined,
				linkArtifact: typeof params.linkArtifact === "string" ? params.linkArtifact : undefined,
			});
			return {
				content: [{ type: "text", text: `Updated item ${formatItemSummary(item)}` }],
				details: { v: 1, item },
			};
		},
	};
}

export function makeItemNoteTool(): ToolDefinition {
	return {
		name: "item_note",
		label: "Bots · item note",
		description: "Append a progress note/comment to an existing research item.（添加研究事项进展备注）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				id: { type: "string" },
				text: { type: "string" },
				author: { type: "string" },
			},
			required: ["id", "text"],
			additionalProperties: false,
		},
		execute: async (_id, rawParams) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			const item = noteItem({
				id: typeof params.id === "string" ? params.id : "",
				text: typeof params.text === "string" ? params.text : "",
				author: typeof params.author === "string" ? params.author : undefined,
			});
			return {
				content: [{ type: "text", text: `Added note to ${formatItemSummary(item)}` }],
				details: { v: 1, item },
			};
		},
	};
}

export function makeItemCloseTool(): ToolDefinition {
	return {
		name: "item_close",
		label: "Bots · item close",
		description:
			"Close a research item as done or cancelled with optimistic locking.（关闭完成研究待办事项）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				id: { type: "string" },
				expectedVersion: { type: "integer", minimum: 1 },
				outcome: { type: "string", enum: ["done", "cancelled"] },
				reason: { type: "string" },
			},
			required: ["id", "expectedVersion", "outcome"],
			additionalProperties: false,
		},
		execute: async (_id, rawParams) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			if (typeof params.id !== "string" || typeof params.expectedVersion !== "number") {
				throw new Error("item_close requires id and expectedVersion.");
			}
			const item = closeItem({
				id: params.id,
				expectedVersion: params.expectedVersion,
				outcome: params.outcome as "done" | "cancelled",
				reason: typeof params.reason === "string" ? params.reason : undefined,
			});
			return {
				content: [{ type: "text", text: `Closed item ${formatItemSummary(item)}` }],
				details: { v: 1, item },
			};
		},
	};
}

export function makeItemListTool(): ToolDefinition {
	return {
		name: "item_list",
		label: "Bots · item list",
		description: "List research items from the ledger (read-only).（查询研究待办事项列表）",
		parameters: {
			type: "object",
			properties: {
				status: { type: "string", enum: ["in_progress", "waiting", "needs_you", "done", "cancelled"] },
				projectId: { type: "string" },
				includeClosed: { type: "boolean" },
			},
			additionalProperties: false,
		},
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		execute: async (_id, rawParams) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			const items = readItems({
				status: typeof params.status === "string" ? (params.status as ItemStatus) : undefined,
				projectId: typeof params.projectId === "string" ? params.projectId : undefined,
				includeClosed: params.includeClosed === true,
			});
			const text = items.length > 0 ? items.map(formatItemSummary).join("\n") : "No matching research items.";
			return {
				content: [{ type: "text", text }],
				details: { v: 1, count: items.length, items },
			};
		},
	};
}

export function makeItemShowTool(): ToolDefinition {
	return {
		name: "item_show",
		label: "Bots · item show",
		description: "Show full details of a single research item by id (read-only).（查询单条研究待办详情）",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string" },
			},
			required: ["id"],
			additionalProperties: false,
		},
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		execute: async (_id, rawParams) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			const id = typeof params.id === "string" ? params.id.trim() : "";
			if (!id) throw new Error("item_show requires a non-empty id.");
			const item = readItem(id);
			if (!item) {
				return {
					content: [{ type: "text", text: `Item not found: ${id}` }],
					details: { v: 1, found: false, id },
				};
			}
			return {
				content: [{ type: "text", text: JSON.stringify(item, null, 2) }],
				details: { v: 1, found: true, item },
			};
		},
	};
}
