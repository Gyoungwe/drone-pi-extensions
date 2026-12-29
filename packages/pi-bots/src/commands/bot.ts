import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { discoverBots, findBotInRoster, verifyBundledBot } from "../discovery.js";
import { ensureBotApproved } from "../runtime/approval.js";
import { DEFAULT_MAX_TURNS, DEFAULT_STALL_ABORT_THRESHOLD } from "../runtime/budget-guard.js";
import { dispatchChildBot } from "../runtime/child-runner.js";
import { getRuntimeState } from "../runtime/state.js";
import type {
	BotDefinition,
	BotIdentityEntry,
	DispatchUsageSummary,
	HandoffBrief,
	RunBudget,
} from "../types.js";
import { DEFAULT_RUN_BUDGET } from "../types.js";
import { handleBotCreate } from "./bot-create.js";

export const BOT_IDENTITY_ENTRY_TYPE = "pi-bots:identity";
export const DEFAULT_BOT_RUN_MAX_TOKENS = DEFAULT_RUN_BUDGET.maxTokens;
export const DEFAULT_BOT_RUN_MAX_TURNS = DEFAULT_MAX_TURNS;
export const DEFAULT_BOT_RUN_MAX_STALL = DEFAULT_STALL_ABORT_THRESHOLD;

const MAIN_CORE_HARNESS_TOOLS: readonly string[] = [
	"capability_load",
	"tool_search",
	"codemode",
	"subagent",
	"bot_roster",
	"ask_user",
	"deliver_files",
	"todo",
	"memory_save",
	"drone_calendar",
];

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
	const previousIdentity = getRuntimeState().sessionIdentities.get(sessionId);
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
		if (bot.id === "main") {
			for (const coreTool of MAIN_CORE_HARNESS_TOOLS) allowedSet.add(coreTool.toLowerCase());
			const wasMainOrUnset = !previousIdentity || previousIdentity.botId === "main";
			if (wasMainOrUnset && typeof pi.getActiveTools === "function") {
				for (const activeTool of pi.getActiveTools()) allowedSet.add(activeTool.toLowerCase());
			}
		}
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
	if (!found) return notifyOrLog(ctx, `Bot "${idQuery}" not found.`, "error");
	const verified = await verifyBundledBot(found, pi.events);
	const approval = await ensureBotApproved({
		bot: verified,
		events: pi.events,
		hasUI: ctx.hasUI,
		ui: ctx.hasUI ? ctx.ui : undefined,
	});
	if (!approval.approved) return notifyOrLog(ctx, approval.reason ?? "Bot approval declined.", "warning");
	await applyBotIdentity(pi, ctx, verified);
	notifyOrLog(ctx, `Switched session to bot "${verified.name}" (${verified.id}).`, "info");
}

export interface ParsedBotRunArgs {
	botId: string;
	source: "interactive" | "channel" | "schedule";
	prompt: string;
	budget?: Partial<RunBudget>;
	error?: string;
}

const RUN_BUDGET_FLAGS = {
	"--max-tokens": { key: "maxTokens", limit: DEFAULT_BOT_RUN_MAX_TOKENS },
	"--max-turns": { key: "maxTurns", limit: DEFAULT_BOT_RUN_MAX_TURNS },
	"--max-stall": { key: "maxStall", limit: DEFAULT_BOT_RUN_MAX_STALL },
} as const;

type RunBudgetFlag = keyof typeof RUN_BUDGET_FLAGS;

function parseTighteningLimit(
	flag: string,
	raw: string | undefined,
	defaultLimit: number,
): { error: string } | { value: number } {
	if (raw === undefined || !/^\d+$/u.test(raw)) {
		return { error: `Invalid ${flag} value "${raw ?? ""}": must be a positive integer.` };
	}
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		return { error: `Invalid ${flag} value "${raw}": must be a positive integer.` };
	}
	return { value: Math.min(parsed, defaultLimit) };
}

function matchBudgetFlag(
	token: string,
	nextToken: string | undefined,
): { flag: RunBudgetFlag; raw: string | undefined; consumedNext: boolean } | undefined {
	if (Object.hasOwn(RUN_BUDGET_FLAGS, token)) {
		return { flag: token as RunBudgetFlag, raw: nextToken, consumedNext: true };
	}
	const eqIdx = token.indexOf("=");
	if (eqIdx > 0) {
		const prefix = token.slice(0, eqIdx);
		if (Object.hasOwn(RUN_BUDGET_FLAGS, prefix)) {
			return { flag: prefix as RunBudgetFlag, raw: token.slice(eqIdx + 1), consumedNext: false };
		}
	}
	return undefined;
}

export function parseRunArgs(tokens: string[]): ParsedBotRunArgs {
	const botId = tokens[0] ?? "";
	let source: "interactive" | "channel" | "schedule" = "interactive";
	let seenSource = false;
	const budget: Partial<RunBudget> = {};
	let promptStart = tokens.length;
	for (let i = 1; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === "--") {
			promptStart = i + 1;
			break;
		}
		if (token === "--source" || token.startsWith("--source=")) {
			if (seenSource) {
				return { botId, source, prompt: "", error: "Duplicate --source flag is not allowed." };
			}
			const hasEq = token.startsWith("--source=");
			const val = hasEq ? token.slice("--source=".length) : tokens[i + 1];
			if (val !== "interactive" && val !== "channel" && val !== "schedule") {
				return {
					botId,
					source,
					prompt: "",
					error: `Invalid --source value "${val ?? ""}": must be interactive, channel, or schedule.`,
				};
			}
			source = val;
			seenSource = true;
			if (!hasEq) i += 1;
			continue;
		}
		const matched = matchBudgetFlag(token, tokens[i + 1]);
		if (matched) {
			const spec = RUN_BUDGET_FLAGS[matched.flag];
			const parsed = parseTighteningLimit(matched.flag, matched.raw, spec.limit);
			if ("error" in parsed) return { botId, source, prompt: "", error: parsed.error };
			const existing = budget[spec.key];
			budget[spec.key] = existing === undefined ? parsed.value : Math.min(existing, parsed.value);
			if (matched.consumedNext) i += 1;
			continue;
		}
		promptStart = i;
		break;
	}
	return {
		botId,
		source,
		prompt: tokens.slice(promptStart).join(" ").trim(),
		...(Object.keys(budget).length > 0 ? { budget } : {}),
	};
}

function buildDispatchResultDetails(outcome: Awaited<ReturnType<typeof dispatchChildBot>>) {
	const summary = outcome.summary ?? (outcome.text || undefined);
	const total = Number.isFinite(outcome.tokenUsage) && outcome.tokenUsage >= 0 ? outcome.tokenUsage : 0;
	const usage: DispatchUsageSummary = outcome.usage ?? {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: total,
		costUsd: 0,
	};
	return {
		...outcome.details,
		...(outcome.handoffId ? { handoffId: outcome.handoffId } : {}),
		...(summary ? { summary } : {}),
		...(outcome.verdict ? { verdict: outcome.verdict } : {}),
		usage,
	};
}

async function handleBotDispatch(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	tokens: string[],
	isRun: boolean,
): Promise<void> {
	const parsed: ParsedBotRunArgs = isRun
		? parseRunArgs(tokens)
		: { botId: tokens[0] ?? "", source: "interactive", prompt: tokens.slice(1).join(" ").trim() };
	if (parsed.error) return notifyOrLog(ctx, parsed.error, "error");
	const { botId, source, prompt, budget } = parsed;
	if (!botId || !prompt) {
		const usage = isRun
			? "run <id> [--source channel|schedule] [--max-tokens <n>] [--max-turns <n>] [--max-stall <n>]"
			: "ask <id>";
		return notifyOrLog(ctx, `Usage: /bot ${usage} <prompt>`, "warning");
	}
	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const found = findBotInRoster(roster, botId);
	if (!found) return notifyOrLog(ctx, `Bot "${botId}" not found.`, "error");
	const verified = await verifyBundledBot(found, pi.events);
	const approval = await ensureBotApproved({
		bot: verified,
		events: pi.events,
		hasUI: ctx.hasUI,
		ui: ctx.hasUI ? ctx.ui : undefined,
	});
	if (!approval.approved) return notifyOrLog(ctx, approval.reason ?? "Bot approval declined.", "warning");
	const outcome = await dispatchChildBot({
		pi,
		ctx,
		targetBot: verified,
		task: prompt,
		brief: buildMinimalBrief(verified, prompt, source),
		source,
		...(budget ? { budget } : {}),
	});
	const sourceTag = source === "channel" ? "来源：频道\n" : source === "schedule" ? "来源：例行任务\n" : "";
	pi.sendMessage({
		customType: "pi-bots.dispatch-result",
		content: `${sourceTag}[${verified.name} (${outcome.runId})] ${outcome.text || outcome.status}`,
		display: true,
		details: buildDispatchResultDetails(outcome),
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
