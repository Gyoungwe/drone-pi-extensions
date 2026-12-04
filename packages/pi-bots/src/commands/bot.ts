import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { discoverBots, findBotInRoster, verifyBundledBot } from "../discovery.js";
import { ensureBotApproved } from "../runtime/approval.js";
import { dispatchChildBot } from "../runtime/child-runner.js";
import { getRuntimeState } from "../runtime/state.js";
import type { BotDefinition, BotIdentityEntry, HandoffBrief } from "../types.js";
import { handleBotCreate } from "./bot-create.js";

export const BOT_IDENTITY_ENTRY_TYPE = "pi-bots:identity";

function buildMinimalBrief(
	bot: BotDefinition,
	prompt: string,
	source: "channel" | "schedule" | "interactive",
): HandoffBrief {
	const sourceLabel =
		source === "channel" ? "来源：频道" : source === "schedule" ? "来源：例行任务" : "来源：命令";
	return {
		goal: prompt.slice(0, 200),
		scope: `Triggered for bot ${bot.id} (${sourceLabel}).`,
		acceptance: "Complete the requested task accurately within tool permissions.",
		verify: "Cite files or evidence for any concrete claims.",
		report: `Include "${sourceLabel}" and a concise summary of results.`,
	};
}

function notifyOrLog(
	ctx: ExtensionContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
}

async function applyBotIdentity(pi: ExtensionAPI, ctx: ExtensionContext, bot: BotDefinition): Promise<void> {
	const sessionId = ctx.sessionManager.getSessionId();
	getRuntimeState().sessionIdentities.set(sessionId, { botId: bot.id, bot, isChild: false });

	const entry: BotIdentityEntry = {
		v: 1,
		botId: bot.id,
		name: bot.name,
		...(bot.avatar ? { avatar: bot.avatar } : {}),
	};
	pi.appendEntry(BOT_IDENTITY_ENTRY_TYPE, entry);

	const allTools = pi.getAllTools().map((t) => t.name);
	if (allTools.length > 0 && !bot.tools.includes("*")) {
		const allowedSet = new Set(bot.tools.map((t) => t.toLowerCase()));
		const filtered = allTools.filter((name) => allowedSet.has(name.toLowerCase()));
		pi.setActiveTools(filtered);
	}
	if (bot.model && ctx.modelRegistry) {
		const parts = bot.model.split("/");
		const target =
			parts.length === 2
				? ctx.modelRegistry.find(parts[0], parts[1])
				: ctx.modelRegistry.getAll().find((m) => m.id === bot.model);
		if (target) await pi.setModel(target);
	}
}

async function handleBotList(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const lines =
		roster.length > 0
			? roster.map(
					(b) =>
						`${b.id} (${b.name}) [${b.sourceKind}${b.bundled ? ", bundled" : ""}] enabled=${b.enabled} tools=${b.tools.join(",")}`,
				)
			: ["No bots found."];
	notifyOrLog(ctx, lines.join("\n"), "info");
}

async function handleBotUse(pi: ExtensionAPI, ctx: ExtensionCommandContext, idQuery: string): Promise<void> {
	if (!idQuery) {
		notifyOrLog(ctx, "Usage: /bot use <id>", "warning");
		return;
	}
	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const found = findBotInRoster(roster, idQuery);
	if (!found) {
		notifyOrLog(ctx, `Bot "${idQuery}" not found.`, "error");
		return;
	}
	const verified = await verifyBundledBot(found, pi.events);
	const approval = await ensureBotApproved({
		bot: verified,
		events: pi.events,
		hasUI: ctx.hasUI,
		ui: ctx.hasUI ? ctx.ui : undefined,
	});
	if (!approval.approved) {
		notifyOrLog(ctx, approval.reason ?? "Bot approval declined.", "warning");
		return;
	}
	await applyBotIdentity(pi, ctx, verified);
	notifyOrLog(ctx, `Switched session to bot "${verified.name}" (${verified.id}).`, "info");
}

function parseRunArgs(tokens: string[]): {
	botId: string;
	source: "interactive" | "channel" | "schedule";
	prompt: string;
} {
	const botId = tokens[0] ?? "";
	let source: "interactive" | "channel" | "schedule" = "interactive";
	const rest: string[] = [];
	for (let i = 1; i < tokens.length; i += 1) {
		if (tokens[i] === "--source" && i + 1 < tokens.length) {
			const val = tokens[i + 1];
			if (val === "channel" || val === "schedule") source = val;
			i += 1;
			continue;
		}
		rest.push(tokens[i]);
	}
	return { botId, source, prompt: rest.join(" ").trim() };
}

async function handleBotDispatch(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	tokens: string[],
	isRun: boolean,
): Promise<void> {
	const { botId, source, prompt } = isRun
		? parseRunArgs(tokens)
		: { botId: tokens[0] ?? "", source: "interactive" as const, prompt: tokens.slice(1).join(" ").trim() };
	if (!botId || !prompt) {
		notifyOrLog(
			ctx,
			`Usage: /bot ${isRun ? "run <id> [--source channel|schedule]" : "ask <id>"} <prompt>`,
			"warning",
		);
		return;
	}
	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const found = findBotInRoster(roster, botId);
	if (!found) {
		notifyOrLog(ctx, `Bot "${botId}" not found.`, "error");
		return;
	}
	const verified = await verifyBundledBot(found, pi.events);
	const approval = await ensureBotApproved({
		bot: verified,
		events: pi.events,
		hasUI: ctx.hasUI,
		ui: ctx.hasUI ? ctx.ui : undefined,
	});
	if (!approval.approved) {
		notifyOrLog(ctx, approval.reason ?? "Bot approval declined.", "warning");
		return;
	}
	const brief = buildMinimalBrief(verified, prompt, source);
	const outcome = await dispatchChildBot({
		pi,
		ctx,
		targetBot: verified,
		task: prompt,
		brief,
		source,
	});
	const sourceTag = source === "channel" ? "来源：频道\n" : source === "schedule" ? "来源：例行任务\n" : "";
	pi.sendMessage({
		customType: "pi-bots.dispatch-result",
		content: `${sourceTag}[${verified.name} (${outcome.runId})] ${outcome.text || outcome.status}`,
		display: true,
		details: outcome.details,
	});
}

export function registerBotCommand(pi: ExtensionAPI): void {
	pi.registerCommand("bot", {
		description:
			"Manage and dispatch bots: /bot list | use <id> | ask <id> <prompt> | run <id> [--source channel|schedule] <prompt> | create [--overwrite] <json>",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const tokens = trimmed.split(/\s+/u).filter(Boolean);
			const sub = tokens[0] ?? "list";
			const rest = tokens.slice(1);
			if (sub === "list") {
				await handleBotList(pi, ctx);
				return;
			}
			if (sub === "use") {
				await handleBotUse(pi, ctx, rest[0] ?? "");
				return;
			}
			if (sub === "ask") {
				await handleBotDispatch(pi, ctx, rest, false);
				return;
			}
			if (sub === "run") {
				await handleBotDispatch(pi, ctx, rest, true);
				return;
			}
			if (sub === "create") {
				const rawCreateArgs = trimmed.slice(sub.length).trim();
				await handleBotCreate(pi, ctx, rawCreateArgs);
				return;
			}
			notifyOrLog(ctx, `Unknown /bot subcommand "${sub}". Use list, use, ask, run, or create.`, "warning");
		},
	});
}
