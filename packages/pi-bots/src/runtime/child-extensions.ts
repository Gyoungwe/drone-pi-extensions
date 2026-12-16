import type { PackageSource, SettingsManager } from "@earendil-works/pi-coding-agent";
import { botCapabilities, isWriteToolName } from "../definition.js";
import type { BotDefinition } from "../types.js";

type InMemorySettingsArg = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

const READONLY_EXTENSION_RE = /\.readonly\.[^/\\]+$/u;
/** Write tools for review-bot stripping that are already provided (identity-gated) by `*.readonly.*` entries. */
const READONLY_ENTRY_WRITE_TOOLS = new Set(["memory_save"]);
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXTENSION_SETTINGS_KEY_RE = /^pi-[a-z0-9][a-z0-9-]*$/u;

export function needsWritableChildExtensions(
	bot: Pick<BotDefinition, "id" | "tools"> & Partial<Pick<BotDefinition, "capabilities">>,
): boolean {
	if (!botCapabilities(bot.id, bot).exec) return false;
	return bot.tools.some((tool) => {
		const lower = tool.trim().toLowerCase();
		return lower === "*" || (isWriteToolName(lower) && !READONLY_ENTRY_WRITE_TOOLS.has(lower));
	});
}

export function buildChildPackageSpecs(
	bot: Pick<BotDefinition, "id" | "tools" | "extensions"> & Partial<Pick<BotDefinition, "capabilities">>,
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
		if (!FORBIDDEN_RECORD_KEYS.has(name) && Object.hasOwn(source, name)) {
			picked[name] = source[name];
		}
	}
	return Object.keys(picked).length > 0 ? picked : undefined;
}

export function pickChildExtensionSettings(parentSettings: unknown): Record<string, unknown> {
	if (!parentSettings || typeof parentSettings !== "object" || Array.isArray(parentSettings)) {
		return {};
	}
	const source = parentSettings as Record<string, unknown>;
	const picked: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		if (!FORBIDDEN_RECORD_KEYS.has(key) && EXTENSION_SETTINGS_KEY_RE.test(key)) {
			picked[key] = source[key];
		}
	}
	return picked;
}

export function buildChildSettingsInit(
	bot: Pick<BotDefinition, "id" | "tools" | "extensions" | "mcpServers"> &
		Partial<Pick<BotDefinition, "capabilities">>,
	parentSettings: unknown,
): InMemorySettingsArg & Record<string, unknown> {
	const packages = buildChildPackageSpecs(bot);
	const mcpServers = pickChildMcpServers(parentSettings, bot.mcpServers);
	const extensionSettings = pickChildExtensionSettings(parentSettings);
	return {
		...extensionSettings,
		...(packages.length > 0 ? { packages } : {}),
		...(mcpServers ? { mcpServers } : {}),
	};
}
