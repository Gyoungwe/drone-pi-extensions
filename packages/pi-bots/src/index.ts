import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BOT_IDENTITY_ENTRY_TYPE, registerBotCommand } from "./commands/bot.js";
import { registerItemsCommands } from "./commands/items.js";
import { registerSwarmCommand } from "./commands/swarm.js";
import { registerWaitsCommands } from "./commands/waits.js";
import { discoverBots, findBotInRoster } from "./discovery.js";
import { BOT_EVENTS } from "./events.js";
import {
	attachBudgetExtensionListener,
	isInternalSubagentPrompt,
	refreshRootBudgetForSession,
} from "./runtime/budget-guard.js";
import { attachCapabilities } from "./runtime/dispatch-access.js";
import { attachHandoffQueryResponder } from "./runtime/handoff-query.js";
import { attachMemoryResponder } from "./runtime/memory-responder.js";
import { getRuntimeState } from "./runtime/state.js";
import { attachWaitEventListener } from "./runtime/waits.js";
import { extendPlanBudgetLimit, syncPlanBudgetUsed } from "./swarm/budget-sync.js";
import { createEphemeralMemberSync } from "./swarm/swarm-board-db.js";
import { makeResearchPlanTool } from "./swarm/tools.js";
import { makeBotReplyTool, makeBotReportTool, makeBotSendTool } from "./tools/bot-comm.js";
import { makeHandoffCandidatesTool } from "./tools/handoff-candidates.js";
import { makeItemCloseTool, makeItemNoteTool, makeItemOpenTool, makeItemUpdateTool } from "./tools/items.js";
import { makeBotProposeTool } from "./tools/propose.js";
import { detectSubagentConflict, makeSubagentTool } from "./tools/subagent.js";
import { makeSubagentControlTool } from "./tools/subagent-control.js";
import { makeBotWaitTool } from "./tools/waits.js";
import type { BotIdentityEntry } from "./types.js";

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

function registerCompactionBudgetListeners(pi: ExtensionAPI): void {
	attachBudgetExtensionListener(pi.events);
	pi.events.on(BOT_EVENTS.sessionCompacted, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as { sessionId?: unknown; cwd?: unknown; agentDir?: unknown };
		const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
		if (!sessionId) return;
		const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : process.cwd();
		const agentDir =
			typeof payload.agentDir === "string" && payload.agentDir.trim() ? payload.agentDir.trim() : undefined;
		refreshRootBudgetForSession(sessionId, cwd, agentDir);
	});
	pi.on("session_compact", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (sessionId) refreshRootBudgetForSession(sessionId, ctx.cwd);
	});
}

/**
 * Full entry (`dist/index.mjs`): main session and standalone bot sessions.
 * Registers `subagent`, `handoff_candidates`, `/bot` command, agents/ write guard,
 * `before_agent_start` role prompt switching, and memory/handoff event responders.
 */
export default function piBots(pi: ExtensionAPI) {
	getRuntimeState().budgetSync = syncPlanBudgetUsed;
	getRuntimeState().planBudgetExtend = extendPlanBudgetLimit;
	pi.registerTool(makeSubagentTool(pi, { ephemeralMemberSync: createEphemeralMemberSync() }));
	pi.registerTool(makeSubagentControlTool(pi));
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
	const planTool = makeResearchPlanTool(pi);
	getRuntimeState().planTools.set(pi, planTool);
	pi.registerTool(planTool);
	registerBotCommand(pi);
	registerItemsCommands(pi);
	registerSwarmCommand(pi);
	registerWaitsCommands(pi);

	pi.on("session_start", async (_event, ctx) => {
		attachMemoryResponder(pi.events);
		attachHandoffQueryResponder(pi.events);
		attachWaitEventListener(pi);
		await restoreBotIdentity(pi, ctx);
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
		if (event.messageType === "user" && !isInternalSubagentPrompt(event.prompt)) {
			refreshRootBudgetForSession(sessionId, ctx.cwd);
		}
		const identity = getRuntimeState().sessionIdentities.get(sessionId);
		const rolePrompt = identity?.bot?.prompt?.trim();
		if (!identity || !rolePrompt) return undefined;
		// Pi 1.9: write active bot role prompt to a dedicated section so Prompt Cache
		// stays intact across both user and custom triggerTurn runs.
		const header = `[Active Bot: ${identity.bot?.name ?? identity.botId} (${identity.botId})]`;
		if (event.systemPromptOptions?.sections) {
			event.systemPromptOptions.sections["pi-bots"] = `${header}\n${rolePrompt}`;
		}
		return undefined;
	});

	registerCompactionBudgetListeners(pi);
	attachCapabilities(pi);
}
