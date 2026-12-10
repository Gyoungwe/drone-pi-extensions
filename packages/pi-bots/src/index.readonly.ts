import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAgentDirWriteBlocked, isReviewWriteBlocked } from "./runtime/guards.js";
import { attachHandoffQueryResponder } from "./runtime/handoff-query.js";
import { attachMemoryResponder } from "./runtime/memory-responder.js";
import { getRuntimeState } from "./runtime/state.js";
import { makeBotAskParentTool, makeBotReportDoneTool } from "./tools/bot-receipt-tools.js";
import { makeContactSupervisorTool, makeHandoffReportTool } from "./tools/child-tools.js";
import { makeItemListTool, makeItemShowTool } from "./tools/items.js";
import { makeBotRosterTool } from "./tools/roster.js";
import { makeSubagentTool, SUBAGENT_TOOL_NAME } from "./tools/subagent.js";

/**
 * Read-only entry (`dist/index.readonly.mjs`): loaded by default alongside `dist/index.mjs`
 * and loaded exclusively in bot child sessions.
 * - At load time: registers only read-only `bot_roster` (`readOnlyHint: true`) to avoid conflicts.
 * - At `session_start`: attaches deduped memory/handoff responders; when running inside a child
 *   session (`RunContext` present in process), registers `contact_supervisor`, `handoff_report`,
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
		if (!existingNames.has("contact_supervisor")) {
			pi.registerTool(makeContactSupervisorTool());
		}
		if (!existingNames.has("handoff_report")) {
			pi.registerTool(makeHandoffReportTool(pi));
		}
		if (!existingNames.has("bot_report_done")) pi.registerTool(makeBotReportDoneTool(pi));
		if (!existingNames.has("bot_ask_parent")) pi.registerTool(makeBotAskParentTool(pi));
		if (runCtx.botId !== "review" && !existingNames.has(SUBAGENT_TOOL_NAME)) {
			pi.registerTool(makeSubagentTool(pi));
		}
	});

	pi.on("tool_call", (event, ctx) => {
		const agentBlock = isAgentDirWriteBlocked(event.toolName, event.input, ctx.cwd);
		if (agentBlock) return { block: true, reason: agentBlock };

		const sessionId = ctx.sessionManager.getSessionId();
		const runCtx = getRuntimeState().runContexts.get(sessionId);
		if (runCtx?.botId === "review") {
			const reviewBlock = isReviewWriteBlocked(event.toolName, pi.getAllTools());
			if (reviewBlock) return { block: true, reason: reviewBlock };
		}
		return undefined;
	});
}
