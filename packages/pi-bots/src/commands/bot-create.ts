import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { discoverBots } from "../discovery.js";
import { getPiBotsPaths } from "../paths.js";
import { writeFileAtomic } from "../store/atomic.js";
import {
	buildBotProposalDraft,
	PROTECTED_BUNDLED_BOT_IDS,
	renderBotProposalMarkdown,
} from "../tools/propose.js";

function notify(
	ctx: ExtensionCommandContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
}

interface ParsedCreateInput {
	payload: Record<string, unknown>;
	overwrite: boolean;
}

function parseCreateArgs(rawArgs: string): ParsedCreateInput {
	let text = rawArgs.trim();
	let overwrite = false;
	if (text.startsWith("--overwrite")) {
		overwrite = true;
		text = text.slice("--overwrite".length).trim();
	} else if (text.endsWith("--overwrite")) {
		overwrite = true;
		text = text.slice(0, -"--overwrite".length).trim();
	}
	if (!text) {
		throw new Error('Usage: /bot create [--overwrite] {"name":"...","description":"...","body":"..."}');
	}
	if (text.startsWith("{")) {
		const parsed = JSON.parse(text) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("/bot create JSON payload must be an object.");
		}
		const rec = parsed as Record<string, unknown>;
		if (rec.overwrite === true) overwrite = true;
		return { payload: rec, overwrite };
	}
	throw new Error('Usage: /bot create [--overwrite] {"name":"...","description":"...","body":"..."}');
}

export async function handleBotCreate(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	rawArgs: string,
): Promise<boolean> {
	if (!ctx.hasUI) {
		return false;
	}
	let parsed: ParsedCreateInput;
	try {
		parsed = parseCreateArgs(rawArgs);
	} catch (error) {
		notify(ctx, errorMessage(error), "warning");
		return false;
	}

	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const existingIds = new Set(roster.map((b) => b.id));
	const protectedIds = new Set<string>(PROTECTED_BUNDLED_BOT_IDS);
	for (const bot of roster) {
		if (bot.bundled) protectedIds.add(bot.id);
	}

	let draftResult: ReturnType<typeof buildBotProposalDraft>;
	try {
		draftResult = buildBotProposalDraft(parsed.payload, existingIds, protectedIds);
	} catch (error) {
		notify(ctx, errorMessage(error), "error");
		return false;
	}

	const { draft } = draftResult;
	if (protectedIds.has(draft.id)) {
		notify(
			ctx,
			`Refused: "${draft.id}" is a protected bundled bot id and cannot be created or overwritten.`,
			"error",
		);
		return false;
	}

	const targetPath = join(getPiBotsPaths().userAgentsDir, `${draft.id}.md`);
	const fileExists = existsSync(targetPath);
	if (fileExists && !parsed.overwrite) {
		notify(
			ctx,
			`Refused: bot file already exists at ${targetPath}. Pass --overwrite to replace it.`,
			"error",
		);
		return false;
	}

	const markdown = renderBotProposalMarkdown(draft);
	const mcpLine = draft.mcpServers?.length ? `\nMCP servers: ${draft.mcpServers.join(", ")}` : "";
	const confirmed = await ctx.ui.confirm(
		`Create bot "${draft.name}" (${draft.id})?`,
		`Target: ${targetPath}\nTools: ${draft.tools.join(", ")}${mcpLine}\nPermission: ${draft.permission}\n\n${markdown.slice(0, 600)}`,
	);
	if (!confirmed) {
		notify(ctx, `Cancelled creating bot "${draft.id}".`, "warning");
		return false;
	}

	if (fileExists && parsed.overwrite) {
		const overwriteConfirmed = await ctx.ui.confirm(
			`Overwrite existing bot "${draft.id}"?`,
			`This will replace ${targetPath}.`,
		);
		if (!overwriteConfirmed) {
			notify(ctx, `Cancelled overwriting bot "${draft.id}".`, "warning");
			return false;
		}
	}

	writeFileAtomic(targetPath, markdown);
	notify(ctx, `Created bot "${draft.name}" (${draft.id}) at ${targetPath}.`, "info");
	return true;
}
