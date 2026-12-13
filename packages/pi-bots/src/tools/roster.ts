import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { discoverBots } from "../discovery.js";
import { getRuntimeState } from "../runtime/state.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

export function makeBotRosterTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_roster",
		label: "Bots · roster",
		description:
			"List discovered bots, their sources, enabled state, and the current session bot identity.（查看可用Bot列表与角色）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
		execute: async (_id, _params, _signal, _update, ctx) => {
			const roster = await discoverBots({
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				events: pi.events,
			});
			const sessionId = ctx.sessionManager.getSessionId();
			const state = getRuntimeState();
			const activeBotId =
				state.runContexts.get(sessionId)?.botId ?? state.sessionIdentities.get(sessionId)?.botId ?? "main";
			const items = roster.map((bot) => ({
				id: bot.id,
				name: bot.name,
				description: bot.description,
				sourceKind: bot.sourceKind,
				enabled: bot.enabled,
				bundled: bot.bundled,
				tools: bot.tools,
				permission: bot.permission,
				calls: bot.calls,
			}));
			const summary =
				items.length > 0
					? items.map((b) => `- ${b.id} (${b.name}, ${b.sourceKind}, enabled=${b.enabled})`).join("\n")
					: "No bots configured.";
			return {
				content: [
					{ type: "text", text: `${JSON.stringify({ v: 1, activeBotId, bots: items })}\n${summary}` },
				],
				details: { v: 1, activeBotId, bots: items },
			};
		},
	};
}
