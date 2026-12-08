import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type ReplyLanguage = "zh" | "en";
const trimmed = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

export function expandHome(rawPath: string, home: string = homedir()): string {
	if (!home) return rawPath;
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(home, rawPath.slice(2));
	return rawPath;
}

export function expandHomePath(value: string): string {
	const clean = value.trim();
	const expanded = expandHome(clean);
	if (expanded !== clean) return expanded;
	return isAbsolute(clean) ? resolve(clean) : resolve(homedir(), clean);
}

export function resolvePiAgentDir(
	env: Readonly<Record<string, string | undefined>> = process.env,
	override?: string,
): string {
	const configured = trimmed(override) ?? trimmed(env.PI_CODING_AGENT_DIR);
	if (!configured) return join(homedir(), ".pi", "agent");
	if (configured === "~") return homedir();
	if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
	return resolve(configured);
}

export function pickSettingWithLegacy(opts: {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly settings: Readonly<Record<string, unknown>>;
	readonly key: string;
	readonly envName: string;
	readonly legacyName?: string | null;
	readonly legacy?: string[];
}): string | undefined {
	const direct = trimmed(opts.env[opts.envName]) ?? trimmed(opts.settings[opts.key]);
	if (direct !== undefined || !opts.legacyName) return direct;
	const fallback = trimmed(opts.env[opts.legacyName]);
	if (fallback !== undefined && opts.legacy) opts.legacy.push(opts.legacyName);
	return fallback;
}

export function parseReplyLanguage(value: string | null | undefined): ReplyLanguage | null {
	const lower = value?.trim().toLowerCase();
	return lower?.startsWith("zh") ? "zh" : lower?.startsWith("en") ? "en" : null;
}
