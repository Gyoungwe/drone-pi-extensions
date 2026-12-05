import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Top-level Pi settings key owned by this package (conventions §1). */
export const SETTINGS_KEY = "pi-core";

export type ReplyLanguage = "zh" | "en";

/** The resolved `pi-core` settings after environment overrides. */
export interface CoreSettings {
	/** `pi-core.taskWorkbench`: defaults to false (off); set "on" to opt into the legacy task_plan workbench gate. */
	readonly taskWorkbench: boolean;
	/** `pi-core.containerRuntime`: the registered container runtime name, if any. */
	readonly containerRuntime: string | null;
	/** `pi-core.replyLanguage`: language of pi-core's own user-facing text. */
	readonly replyLanguage: ReplyLanguage | null;
	/** `pi-core.globalMemoryDir`: global memory directory; null uses `<agentDir>/pi-core/memory`. */
	readonly globalMemoryDir: string | null;
	/** Legacy environment names that were read; callers ask the user to rename them. */
	readonly legacy: readonly string[];
}

/** Legacy names are honoured until pi-core 2.0; README lists the renames. */
const KEYS = {
	taskWorkbench: { env: "PI_CORE_TASK_WORKBENCH", legacy: "DRONE_TASK_WORKBENCH" },
	containerRuntime: { env: "PI_CORE_CONTAINER_RUNTIME", legacy: "DRONE_CONTAINER_RUNTIME" },
	replyLanguage: { env: "PI_CORE_REPLY_LANGUAGE", legacy: "DRONE_REPLY_LANGUAGE" },
	globalMemoryDir: { env: "PI_CORE_GLOBAL_MEMORY_DIR", legacy: null },
} as const;

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** `~` expansion and absolute resolution; relative settings are relative to the home directory. */
export function expandPath(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return join(homedir(), value.slice(2));
	return isAbsolute(value) ? resolve(value) : resolve(homedir(), value);
}

/** Pi's agent directory as `getAgentDir()` resolves it, for modules that cannot import the Pi peer. */
export function defaultAgentDirectory(env: NodeJS.ProcessEnv = process.env): string {
	const configured = text(env.PI_CODING_AGENT_DIR);
	return configured ? expandPath(configured) : join(homedir(), ".pi", "agent");
}

function language(value: string | null): ReplyLanguage | null {
	if (value?.toLowerCase().startsWith("zh")) return "zh";
	if (value?.toLowerCase().startsWith("en")) return "en";
	return null;
}

/** Environment > merged Pi settings > default; legacy `DRONE_*` names only when the new ones are unset. */
export function readCoreSettings(settings: unknown, env: NodeJS.ProcessEnv = process.env): CoreSettings {
	const own =
		settings && typeof settings === "object"
			? (settings as Record<string, unknown>)[SETTINGS_KEY]
			: undefined;
	const values = own && typeof own === "object" ? (own as Record<string, unknown>) : {};
	const legacy: string[] = [];
	const pick = (key: keyof typeof KEYS): string | null => {
		const { env: name, legacy: old } = KEYS[key];
		const value = text(env[name]) ?? text(values[key]);
		if (value !== null || !old) return value;
		const fallback = text(env[old]);
		if (fallback !== null) legacy.push(old);
		return fallback;
	};
	const globalMemoryDir = pick("globalMemoryDir");
	const taskWorkbenchValue = pick("taskWorkbench")?.toLowerCase();
	return {
		taskWorkbench: taskWorkbenchValue === "on" || taskWorkbenchValue === "true",
		containerRuntime: pick("containerRuntime"),
		replyLanguage: language(pick("replyLanguage")),
		globalMemoryDir: globalMemoryDir ? expandPath(globalMemoryDir) : null,
		legacy,
	};
}
