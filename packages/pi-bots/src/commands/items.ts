import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { BOT_EVENTS } from "../events.js";
import { answerItemAsk, readItems } from "../store/items.js";
import type { ItemRecord, ItemStatus } from "../types.js";

function notify(
	ctx: ExtensionCommandContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
}

function formatItemLine(item: ItemRecord): string {
	const openAsks = item.asks.filter((ask) => !ask.answer);
	const suffix: string[] = [];
	if (item.waitingOn) suffix.push(`waiting: ${item.waitingOn}`);
	if (openAsks.length > 0) {
		const first = openAsks[0];
		const opts = first.options?.length
			? ` [${first.options.map((o, i) => `${i + 1}:${o}`).join(" | ")}]`
			: "";
		suffix.push(`ask: ${first.question}${opts}`);
	}
	return `${item.id} [v${item.version}] (${item.status}) ${item.title}${suffix.length ? ` — ${suffix.join("; ")}` : ""}`;
}

function emitItemAnswered(pi: ExtensionAPI, item: ItemRecord, askId: string, answer: string): void {
	pi.events.emit(
		BOT_EVENTS.itemAnswered,
		Object.freeze({
			v: 1,
			itemId: item.id,
			projectId: item.projectId,
			askId,
			answer,
			status: item.status,
			version: item.version,
			linkedSessions: item.linkedSessions,
			linkedRuns: item.linkedRuns,
		}),
	);
}

async function promptInteractiveAnswer(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	needsYouItems: ItemRecord[],
): Promise<void> {
	if (!ctx.hasUI || needsYouItems.length === 0) return;
	const labels = needsYouItems.map((item) => {
		const openAsk = item.asks.find((ask) => !ask.answer);
		return `${item.id}: ${item.title}${openAsk ? ` — ${openAsk.question}` : ""}`;
	});
	const picked = await ctx.ui.select("Select an item to answer", labels);
	if (!picked) return;
	const idx = labels.indexOf(picked);
	const target = needsYouItems[idx];
	const openAsk = target?.asks.find((ask) => !ask.answer);
	if (!target || !openAsk) return;

	const rawAnswer =
		openAsk.options && openAsk.options.length > 0
			? await ctx.ui.select(openAsk.question, openAsk.options)
			: await ctx.ui.input(openAsk.question);
	if (!rawAnswer?.trim()) return;

	const { item, ask } = answerItemAsk({ id: target.id, askId: openAsk.id, answerInput: rawAnswer });
	emitItemAnswered(pi, item, ask.id, ask.answer ?? rawAnswer);
	notify(
		ctx,
		`Answered ${item.id} (${ask.id}): "${ask.answer}". Status is now ${item.status} (v${item.version}).`,
		"info",
	);
}

async function handleItemsList(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const mode = args.trim().toLowerCase();
	const filter =
		mode === "all"
			? { includeClosed: true }
			: mode === "needs_you" || mode === "waiting"
				? { status: mode as ItemStatus }
				: { includeClosed: false };
	const items = readItems(filter);
	if (items.length === 0) {
		notify(ctx, "No matching research items.", "info");
		return;
	}
	notify(ctx, items.map(formatItemLine).join("\n"), "info");
	if (mode !== "waiting") {
		const needsYou = items.filter(
			(item) => item.status === "needs_you" && item.asks.some((ask) => !ask.answer),
		);
		await promptInteractiveAnswer(pi, ctx, needsYou);
	}
}

async function handleItemCommand(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	args: string,
): Promise<void> {
	const trimmed = args.trim();
	const match = /^answer\s+(\S+)\s+([\s\S]+)$/u.exec(trimmed);
	if (!match) {
		notify(ctx, "Usage: /item answer <id> <text-or-option-index>", "warning");
		return;
	}
	const [, itemId, answerInput] = match;
	try {
		const { item, ask } = answerItemAsk({ id: itemId, answerInput });
		emitItemAnswered(pi, item, ask.id, ask.answer ?? answerInput);
		notify(
			ctx,
			`Recorded answer for ${item.id} (${ask.id}): "${ask.answer}". Status: ${item.status} (v${item.version}).`,
			"info",
		);
	} catch (error) {
		const msg = errorMessage(error);
		notify(ctx, `Failed to answer item "${itemId}": ${msg}`, "error");
	}
}

export function registerItemsCommands(pi: ExtensionAPI): void {
	pi.registerCommand("items", {
		description: "List research items and answer pending decisions: /items [all|needs_you|waiting]",
		handler: async (args, ctx) => {
			await handleItemsList(pi, ctx, args);
		},
	});
	pi.registerCommand("item", {
		description: "Answer a pending item ask: /item answer <id> <text-or-option-index>",
		handler: async (args, ctx) => {
			await handleItemCommand(pi, ctx, args);
		},
	});
}
