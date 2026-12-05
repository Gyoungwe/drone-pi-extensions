import type { PackageSource, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isWriteToolName } from "../definition.js";
import type { BotDefinition } from "../types.js";

type InMemorySettingsArg = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

const READONLY_EXTENSION_RE = /\.readonly\.[^/]+$/u;

export function needsWritableChildExtensions(bot: Pick<BotDefinition, "id" | "tools">): boolean {
	return bot.id !== "review" && bot.tools.some((tool) => tool === "*" || isWriteToolName(tool));
}

export function buildChildPackageSpecs(
	bot: Pick<BotDefinition, "id" | "tools" | "extensions">,
): PackageSource[] {
	const writable = needsWritableChildExtensions(bot);
	if (writable) {
		return bot.extensions.map((source) => ({ source }));
	}
	return bot.extensions.map((source) => ({
		source,
		extensions: ["**/*.readonly.*"],
	}));
}

export function filterChildExtensions<T extends { path: string; resolvedPath?: string }>(
	extensions: readonly T[],
	writable: boolean,
): T[] {
	if (writable) return [...extensions];
	return extensions.filter(
		(ext) => ext.path.startsWith("<inline:") || READONLY_EXTENSION_RE.test(ext.resolvedPath ?? ext.path),
	);
}

export function pickChildMcpServers(
	parentSettings: unknown,
	allowedServers: readonly string[],
): Record<string, unknown> | undefined {
	if (allowedServers.length === 0) return undefined;
	if (!parentSettings || typeof parentSettings !== "object" || Array.isArray(parentSettings)) {
		return undefined;
	}
	const raw = (parentSettings as Record<string, unknown>).mcpServers;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const source = raw as Record<string, unknown>;
	const picked: Record<string, unknown> = {};
	for (const name of allowedServers) {
		if (Object.hasOwn(source, name)) {
			picked[name] = source[name];
		}
	}
	return Object.keys(picked).length > 0 ? picked : undefined;
}

export function buildChildSettingsInit(
	bot: Pick<BotDefinition, "id" | "tools" | "extensions" | "mcpServers">,
	parentSettings: unknown,
): InMemorySettingsArg & { mcpServers?: Record<string, unknown> } {
	const packages = buildChildPackageSpecs(bot);
	const mcpServers = pickChildMcpServers(parentSettings, bot.mcpServers);
	return {
		...(packages.length > 0 ? { packages } : {}),
		...(mcpServers ? { mcpServers } : {}),
	};
}
