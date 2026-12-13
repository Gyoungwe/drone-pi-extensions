import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BOT_IDENTITY_ENTRY_TYPE, registerBotCommand } from "./commands/bot.js";
import { registerItemsCommands } from "./commands/items.js";
import { registerWaitsCommands } from "./commands/waits.js";
import { discoverBots, findBotInRoster } from "./discovery.js";
import { isAgentDirWriteBlocked, isReviewWriteBlocked } from "./runtime/guards.js";
import { attachHandoffQueryResponder } from "./runtime/handoff-query.js";
import { attachMemoryResponder } from "./runtime/memory-responder.js";
import { getRuntimeState } from "./runtime/state.js";
import { attachWaitEventListener } from "./runtime/waits.js";
import { makeBotReplyTool, makeBotReportTool, makeBotSendTool } from "./tools/bot-comm.js";
import { makeBotAskParentTool, makeBotReportDoneTool } from "./tools/bot-receipt-tools.js";
import { makeHandoffCandidatesTool } from "./tools/handoff-candidates.js";
import { makeItemCloseTool, makeItemNoteTool, makeItemOpenTool, makeItemUpdateTool } from "./tools/items.js";
import { makeBotProposeTool } from "./tools/propose.js";
import { detectSubagentConflict, makeSubagentTool } from "./tools/subagent.js";
import { makeSubagentControlTools } from "./tools/subagent-control.js";
import { makeBotWaitTool } from "./tools/waits.js";
import type { BotIdentityEntry } from "./types.js";

function registerChildReceiptTools(pi: ExtensionAPI, sessionId: string): void {
	if (!getRuntimeState().runContexts.has(sessionId)) return;
	const existingNames = new Set(pi.getAllTools().map((tool) => tool.name));
	if (!existingNames.has("bot_report_done")) pi.registerTool(makeBotReportDoneTool(pi));
	if (!existingNames.has("bot_ask_parent")) pi.registerTool(makeBotAskParentTool(pi));
}

async function restoreBotIdentity(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const branch = ctx.sessionManager.getBranch();
	let lastIdentity: BotIdentityEntry | undefined;
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === BOT_IDENTITY_ENTRY_TYPE) {
			const data = entry.data as Partial<BotIdentityEntry> | undefined;
			if (data?.v === 1 && typeof data.botId === "string") {
				lastIdentity = data as BotIdentityEntry;
			}
		}
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const targetId = lastIdentity?.botId ?? "main";
	const bot = findBotInRoster(roster, targetId);
	getRuntimeState().sessionIdentities.set(sessionId, {
		botId: targetId,
		...(bot ? { bot } : {}),
		isChild: false,
	});
}

/**
 * Full entry (`dist/index.mjs`): main session and standalone bot sessions.
 * Registers `subagent`, `handoff_candidates`, `/bot` command, agents/ write guard,
 * `before_agent_start` role prompt switching, and memory/handoff event responders.
 */
export default function piBots(pi: ExtensionAPI) {
	pi.registerTool(makeSubagentTool(pi));
	for (const tool of makeSubagentControlTools(pi)) pi.registerTool(tool);
	pi.registerTool(makeHandoffCandidatesTool(pi));
	pi.registerTool(makeItemOpenTool());
	pi.registerTool(makeItemUpdateTool());
	pi.registerTool(makeItemNoteTool());
	pi.registerTool(makeItemCloseTool());
	pi.registerTool(makeBotWaitTool(pi));
	pi.registerTool(makeBotProposeTool(pi));
	pi.registerTool(makeBotSendTool(pi));
	pi.registerTool(makeBotReplyTool(pi));
	pi.registerTool(makeBotReportTool(pi));
	registerBotCommand(pi);
	registerItemsCommands(pi);
	registerWaitsCommands(pi);

	pi.on("session_start", async (_event, ctx) => {
		attachMemoryResponder(pi.events);
		attachHandoffQueryResponder(pi.events);
		attachWaitEventListener(pi);
		await restoreBotIdentity(pi, ctx);
		registerChildReceiptTools(pi, ctx.sessionManager.getSessionId());
		const conflict = detectSubagentConflict(pi);
		if (conflict) {
			const notices = getRuntimeState().pendingNotices;
			const sessionId = ctx.sessionManager.getSessionId();
			const list = notices.get(sessionId) ?? [];
			list.push(conflict);
			notices.set(sessionId, list);
		}
	});

	pi.on("agent_settled", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const notices = getRuntimeState().pendingNotices.get(sessionId);
		if (!notices || notices.length === 0) return;
		getRuntimeState().pendingNotices.delete(sessionId);
		if (!ctx.hasUI) return;
		for (const msg of notices) ctx.ui.notify(msg, "warning");
	});

	pi.on("before_agent_start", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const identity = getRuntimeState().sessionIdentities.get(sessionId);
		const rolePrompt = identity?.bot?.prompt?.trim();
		if (!identity || !rolePrompt) return undefined;
		// Pi 1.7: custom triggerTurn runs keep the active bot prompt stable without treating as a new user question.
		const header = `[Active Bot: ${identity.bot?.name ?? identity.botId} (${identity.botId})]`;
		if (event.messageType === "custom") {
			return { systemPrompt: `${event.systemPrompt}\n\n${header}\n${rolePrompt}` };
		}
		return { systemPrompt: `${event.systemPrompt}\n\n${header}\n${rolePrompt}` };
	});

	pi.on("tool_call", (event, ctx) => {
		const agentBlock = isAgentDirWriteBlocked(event.toolName, event.input, ctx.cwd);
		if (agentBlock) return { block: true, reason: agentBlock };

		const sessionId = ctx.sessionManager.getSessionId();
		const identity = getRuntimeState().sessionIdentities.get(sessionId);
		if (identity?.botId === "review") {
			const reviewBlock = isReviewWriteBlocked(event.toolName, pi.getAllTools());
			if (reviewBlock) return { block: true, reason: reviewBlock };
		}
		return undefined;
	});
}
