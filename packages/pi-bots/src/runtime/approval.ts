import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS, type EventBusLike, requestSingle } from "../events.js";
import type { BotDefinition } from "../types.js";
import { getRuntimeState } from "./state.js";

export interface ApprovalResult {
	approved: boolean;
	reason?: string;
}

function buildPreview(prompt: string, maxChars = 300): string {
	const compact = prompt.trim();
	if (compact.length <= maxChars) return compact;
	return `${compact.slice(0, maxChars)}…`;
}

/**
 * First-use confirmation for non-bundled bots (or bundled bots whose host verification failed).
 * Re-prompts whenever the bot definition's sha256 digest changes. Never skipped by permission:full.
 */
export async function ensureBotApproved(options: {
	bot: BotDefinition;
	events: EventBusLike;
	hasUI: boolean;
	ui?: ExtensionUIContext;
}): Promise<ApprovalResult> {
	const { bot, events, hasUI, ui } = options;
	if (bot.bundled && bot.bundledVerified) return { approved: true };

	const state = getRuntimeState();
	if (state.approvedBots.get(bot.id) === bot.sha256) {
		return { approved: true };
	}

	const hostReply = await requestSingle<{ approved?: boolean; reason?: string }>(
		events,
		BOT_EVENTS.approvalConfirm,
		{
			botId: bot.id,
			name: bot.name,
			sourcePath: bot.sourcePath,
			sourceKind: bot.sourceKind,
			sha256: bot.sha256,
			tools: bot.tools,
			prompt: bot.prompt,
			verificationError: bot.verificationError,
		},
	);
	if (hostReply.claimed) {
		if (hostReply.value?.approved === true) {
			state.approvedBots.set(bot.id, bot.sha256);
			return { approved: true };
		}
		return {
			approved: false,
			reason: hostReply.value?.reason ?? `User declined to run non-bundled bot "${bot.id}".`,
		};
	}

	if (!hasUI || !ui) {
		return {
			approved: false,
			reason: `Cannot run unapproved non-bundled bot "${bot.id}" without an interactive UI confirmation.`,
		};
	}

	const details = [
		`Name: ${bot.name} (id: ${bot.id})`,
		`Source: ${bot.sourcePath} (${bot.sourceKind})`,
		`SHA-256: ${bot.sha256}`,
		`Tools: ${bot.tools.join(", ") || "(none)"}`,
		...(bot.verificationError ? [`Warning: ${bot.verificationError}`] : []),
		`Prompt preview:\n${buildPreview(bot.prompt)}`,
	].join("\n");

	const confirmed = await ui.confirm(`Confirm first use of bot "${bot.name}"?`, details);
	if (!confirmed) {
		return { approved: false, reason: `User declined to run bot "${bot.id}".` };
	}
	state.approvedBots.set(bot.id, bot.sha256);
	return { approved: true };
}
