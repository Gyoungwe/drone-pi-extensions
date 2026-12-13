import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS } from "../events.js";
import { cancelWait, createWait, isWaitEventTopic, readWaits } from "../store/waits.js";
import type { WaitEventTopic, WaitRecord, WaitStatus } from "../types.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

function parseMatchFilter(raw: unknown): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (v === undefined || v === null) continue;
		out[k] = String(v);
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function formatWaitLine(wait: WaitRecord): string {
	const conds: string[] = [];
	if (wait.eventTopic) conds.push(`event=${wait.eventTopic}`);
	if (wait.deadlineAt) conds.push(`by=${wait.deadlineAt}`);
	return `${wait.id} (${wait.status}) bot=${wait.botId} [${conds.join(", ")}] — ${wait.prompt}`;
}

function executeBotWaitAction(pi: ExtensionAPI, rawParams: unknown, ctx?: ExtensionContext) {
	const params = (rawParams ?? {}) as Record<string, unknown>;
	const action = params.action;
	if (action === "create") {
		const rawTopic = params.eventTopic;
		const eventTopic: WaitEventTopic | undefined =
			rawTopic === undefined
				? undefined
				: isWaitEventTopic(rawTopic)
					? rawTopic
					: (() => {
							throw new Error(`Invalid eventTopic: ${String(rawTopic)}`);
						})();
		const projectDir =
			typeof params.projectDir === "string" && params.projectDir.trim() ? params.projectDir.trim() : ctx?.cwd;
		const wait = createWait({
			botId: typeof params.botId === "string" ? params.botId : "",
			prompt: typeof params.prompt === "string" ? params.prompt : "",
			itemId: typeof params.itemId === "string" ? params.itemId : undefined,
			projectId: typeof params.projectId === "string" ? params.projectId : undefined,
			projectDir,
			eventTopic,
			matchFilter: parseMatchFilter(params.matchFilter),
			deadlineAt: typeof params.deadlineAt === "string" ? params.deadlineAt : undefined,
		});
		pi.events.emit(BOT_EVENTS.waitChanged, Object.freeze({ v: 1, action: "create", waitId: wait.id, wait }));
		return {
			content: [{ type: "text" as const, text: `Armed wait ${formatWaitLine(wait)}` }],
			details: { v: 1, action: "create", wait },
		};
	}
	if (action === "cancel") {
		const id = typeof params.id === "string" ? params.id.trim() : "";
		if (!id) throw new Error("bot_wait cancel requires id.");
		const wait = cancelWait(id);
		pi.events.emit(BOT_EVENTS.waitChanged, Object.freeze({ v: 1, action: "cancel", waitId: wait.id, wait }));
		return {
			content: [{ type: "text" as const, text: `Cancelled wait ${formatWaitLine(wait)}` }],
			details: { v: 1, action: "cancel", wait },
		};
	}
	if (action === "list") {
		const waits = readWaits({
			status: typeof params.status === "string" ? (params.status as WaitStatus) : undefined,
			botId: typeof params.botId === "string" ? params.botId : undefined,
			itemId: typeof params.itemId === "string" ? params.itemId : undefined,
			projectId: typeof params.projectId === "string" ? params.projectId : undefined,
			projectDir: typeof params.projectDir === "string" ? params.projectDir : undefined,
			eventTopic: isWaitEventTopic(params.eventTopic) ? params.eventTopic : undefined,
		});
		const text = waits.length > 0 ? waits.map(formatWaitLine).join("\n") : "No matching waits.";
		return {
			content: [{ type: "text" as const, text }],
			details: { v: 1, action: "list", count: waits.length, waits },
		};
	}
	throw new Error(`Unsupported bot_wait action: ${String(action)}`);
}

export function makeBotWaitTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_wait",
		label: "Bots · wait trigger",
		description:
			"Create, list, or cancel one-shot waits triggered by internal events (compute.job_finished, handoff.completed, zotero.item_added, knowledge.changed) or a deadline.（设置事件或定时等待触发）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["create", "list", "cancel"] },
				id: { type: "string" },
				botId: { type: "string" },
				prompt: { type: "string" },
				itemId: { type: "string" },
				projectId: { type: "string" },
				projectDir: { type: "string" },
				eventTopic: {
					type: "string",
					enum: ["compute.job_finished", "handoff.completed", "zotero.item_added", "knowledge.changed"],
				},
				matchFilter: { type: "object", additionalProperties: { type: "string" } },
				deadlineAt: { type: "string" },
				status: { type: "string", enum: ["armed", "fired", "expired", "cancelled"] },
			},
			required: ["action"],
			additionalProperties: false,
		},
		execute: async (_id, rawParams, _signal, _onUpdate, ctx) => executeBotWaitAction(pi, rawParams, ctx),
	};
}
