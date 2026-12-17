import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { botCapabilities } from "./definition.js";
import { attachCapabilities } from "./runtime/dispatch-access.js";
import { attachHandoffQueryResponder } from "./runtime/handoff-query.js";
import { attachMemoryResponder } from "./runtime/memory-responder.js";
import { getRuntimeState } from "./runtime/state.js";
import { makeBotReplyTool, makeBotReportTool } from "./tools/bot-comm.js";
import { makeItemListTool, makeItemShowTool } from "./tools/items.js";
import { makeBotRosterTool } from "./tools/roster.js";
import { makeSubagentTool, SUBAGENT_TOOL_NAME } from "./tools/subagent.js";

/**
 * Read-only entry (`dist/index.readonly.mjs`): loaded by default alongside `dist/index.mjs`
 * and loaded exclusively in bot child sessions.
 * - At load time: registers only read-only `bot_roster` (`readOnlyHint: true`) to avoid conflicts.
 * - At `session_start`: attaches deduped memory/handoff responders; when running inside a child
 *   session (`RunContext` present in process), registers `bot_report`, `bot_reply`,
 *   and guarded `subagent` (omitted for `review` bots).
 */
export default function piBotsReadOnly(pi: ExtensionAPI) {
	pi.registerTool(makeBotRosterTool(pi));
	pi.registerTool(makeItemListTool());
	pi.registerTool(makeItemShowTool());

	pi.on("session_start", (_event, ctx) => {
		attachMemoryResponder(pi.events);
		attachHandoffQueryResponder(pi.events);

		const sessionId = ctx.sessionManager.getSessionId();
		const runCtx = getRuntimeState().runContexts.get(sessionId);
		if (!runCtx) return;

		const existingNames = new Set(pi.getAllTools().map((tool) => tool.name));
		if (!existingNames.has("bot_report")) {
			pi.registerTool(makeBotReportTool(pi));
		}
		if (!existingNames.has("bot_reply")) {
			pi.registerTool(makeBotReplyTool(pi));
		}
		if (runCtx.bot.sourceKind === "ephemeral") {
			const tool = getRuntimeState().parentBridges.get(sessionId)?.planTool;
			if (tool) pi.registerTool({ ...tool, exposure: "direct" });
			return;
		}
		const caps = botCapabilities(runCtx.botId, runCtx.bot);
		if (caps.exec && caps.egress && !existingNames.has(SUBAGENT_TOOL_NAME)) {
			pi.registerTool(makeSubagentTool(pi));
		}
	});

	attachCapabilities(pi);
}
