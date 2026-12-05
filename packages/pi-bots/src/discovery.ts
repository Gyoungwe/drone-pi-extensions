import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseBotMarkdown } from "./definition.js";
import { BOT_EVENTS, type EventBusLike, requestMany, requestSingle } from "./events.js";
import { getPiBotsPaths, projectAgentsDir } from "./paths.js";
import type { BotDefinition, BotSourceKind } from "./types.js";

const DEFAULT_PROTECTED_IDS = new Set(["main", "review"]);

export interface BundledDirContribution {
	dirs?: string[];
	protectedIds?: string[];
}

export interface DiscoverBotsOptions {
	cwd: string;
	projectTrusted: boolean;
	agentDir?: string;
	extraBundledDirs?: string[];
	protectedIds?: string[];
	events?: EventBusLike;
}

function readBotsFromDir(dir: string, sourceKind: BotSourceKind): BotDefinition[] {
	const resolved = resolve(dir);
	if (!existsSync(resolved)) return [];
	const entries = readdirSync(resolved, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	const bots: BotDefinition[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const fullPath = join(resolved, entry.name);
		const raw = readFileSync(fullPath, "utf8");
		bots.push(parseBotMarkdown(raw, { sourcePath: fullPath, sourceKind, bundled: sourceKind === "bundled" }));
	}
	return bots;
}

export function discoverBotsSync(options: Omit<DiscoverBotsOptions, "events">): BotDefinition[] {
	const paths = getPiBotsPaths(options.agentDir);
	const protectedSet = new Set([...DEFAULT_PROTECTED_IDS, ...(options.protectedIds ?? [])]);
	const projectBots = options.projectTrusted ? readBotsFromDir(projectAgentsDir(options.cwd), "project") : [];
	const userBots = readBotsFromDir(paths.userAgentsDir, "user");
	const bundledBots: BotDefinition[] = [];
	for (const dir of options.extraBundledDirs ?? []) {
		bundledBots.push(...readBotsFromDir(dir, "bundled"));
	}
	return mergeBotPrecedence(projectBots, userBots, bundledBots, protectedSet);
}

function mergeBotPrecedence(
	projectBots: BotDefinition[],
	userBots: BotDefinition[],
	bundledBots: BotDefinition[],
	protectedIds: Set<string>,
): BotDefinition[] {
	const bundledById = new Map<string, BotDefinition>();
	for (const bot of bundledBots) {
		if (!bundledById.has(bot.id)) bundledById.set(bot.id, bot);
	}
	const chosen = new Map<string, BotDefinition>();
	for (const bot of [...projectBots, ...userBots, ...bundledBots]) {
		if (chosen.has(bot.id)) continue;
		if (bot.sourceKind === "project" && protectedIds.has(bot.id) && bundledById.has(bot.id)) {
			// Only block project-level spoofing of protected bundled bots; user-level overrides
			// (~/.pi/agent/agents/<id>.md) are explicitly allowed.
			continue;
		}
		chosen.set(bot.id, bot);
	}
	return [...chosen.values()];
}

export async function discoverBots(options: DiscoverBotsOptions): Promise<BotDefinition[]> {
	const extraDirs = [...(options.extraBundledDirs ?? [])];
	const protectedIds = [...(options.protectedIds ?? [])];
	if (options.events) {
		const contributions = await requestMany<BundledDirContribution>(options.events, BOT_EVENTS.agentsDirs, {
			cwd: options.cwd,
		});
		for (const item of contributions) {
			if (!item || typeof item !== "object") continue;
			if (Array.isArray(item.dirs)) {
				for (const dir of item.dirs) {
					if (typeof dir === "string" && dir.trim().length > 0) extraDirs.push(dir.trim());
				}
			}
			if (Array.isArray(item.protectedIds)) {
				for (const id of item.protectedIds) {
					if (typeof id === "string" && id.trim().length > 0) protectedIds.push(id.trim());
				}
			}
		}
	}
	return discoverBotsSync({
		cwd: options.cwd,
		projectTrusted: options.projectTrusted,
		agentDir: options.agentDir,
		extraBundledDirs: extraDirs,
		protectedIds,
	});
}

export async function verifyBundledBot(bot: BotDefinition, events?: EventBusLike): Promise<BotDefinition> {
	if (!bot.bundled || !events) return bot;
	const res = await requestSingle<{ verified?: boolean; reason?: string }>(events, BOT_EVENTS.bundledVerify, {
		botId: bot.id,
		path: bot.sourcePath,
		sha256: bot.sha256,
	});
	if (!res.claimed) return { ...bot, bundledVerified: true };
	if (res.value?.verified === true) return { ...bot, bundledVerified: true };
	return {
		...bot,
		bundled: false,
		bundledVerified: false,
		verificationError: res.value?.reason ?? "Bundled bot failed host digest verification",
	};
}

export function findBotInRoster(roster: BotDefinition[], query: string): BotDefinition | undefined {
	const trimmed = query.trim();
	if (trimmed.length === 0) return undefined;
	const byId = roster.find((bot) => bot.id === trimmed);
	if (byId) return byId;
	const lower = trimmed.toLowerCase();
	return roster.find((bot) => bot.name.toLowerCase() === lower || bot.id.toLowerCase() === lower);
}
