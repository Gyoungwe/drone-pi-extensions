import { join } from "node:path";
import { isRecord } from "@gyoungwe/node-runtime/json-guard";
import { expandHomePath, pickSettingWithLegacy, resolvePiAgentDir } from "@gyoungwe/node-runtime/pi-settings";
import type { KnowledgeDepositMode, KnowledgeProfile, KnowledgeSubagentPolicy } from "./config.js";

/** Top-level Pi settings key owned by this package (convention §1). */
export const SETTINGS_KEY = "pi-knowledge";

export type KnowledgeReviewMode = "automatic" | "strict";

/** The resolved `pi-knowledge` settings after environment overrides. */
export interface KnowledgeSettings {
	/** Whether Knowledge Vault integration is enabled; false disables Vault access everywhere. */
	readonly enabled: boolean;
	/** Absolute Vault directory, or null when the user has not configured one or disabled it. */
	readonly dir: string | null;
	readonly reviewMode: KnowledgeReviewMode;
	readonly researchRoot: string | null;
	readonly profile: KnowledgeProfile;
	readonly depositMode: KnowledgeDepositMode;
	readonly subagentPolicy: KnowledgeSubagentPolicy;
	/** `pi-knowledge.specialists`: specialist mode and limits, validated on use. */
	readonly specialists: unknown;
	/** `pi-knowledge.semantic`: semantic-search provider config, validated on use. */
	readonly semantic: unknown;
	/** "provider/modelId" for knowledge specialists; null uses the session's active model. */
	readonly specialistModel: string | null;
	/** Legacy environment names that were read; callers ask the user to rename them. */
	readonly legacy: readonly string[];
	/** Old Drone application-state directory (holds binding.json), read only for one major version. */
	readonly legacyStateDir: string | null;
}

/** Where settings come from: the merged Pi settings object and the process environment. */
export interface KnowledgeSettingsSource {
	settings(): unknown;
	env?: NodeJS.ProcessEnv;
}

/** Build the unconfigured-Vault guidance using the active Pi agent directory when isolated. */
export function unconfiguredHint(env: NodeJS.ProcessEnv = process.env): string {
	const settingsPath = env.PI_CODING_AGENT_DIR?.trim()
		? join(resolvePiAgentDir(env), "settings.json")
		: "~/.pi/agent/settings.json";
	return `Knowledge Vault is not configured. Add { "pi-knowledge": { "dir": "~/Vault" } } to ${settingsPath} (or .pi/settings.json), or set PI_KNOWLEDGE_DIR.`;
}

/** @deprecated Snapshot at module load; call `unconfiguredHint()` to honour a later `PI_CODING_AGENT_DIR`. */
export const UNCONFIGURED_HINT = unconfiguredHint();

/** Legacy names are honoured until pi-knowledge 2.0; README lists the renames. */
const LEGACY = {
	reviewMode: "DRONE_REVIEW_MODE",
	researchRoot: "DRONE_RESEARCH_WORKBENCH_ROOT",
	stateDir: "DRONE_KNOWLEDGE_DIR",
} as const;

const PROFILES: readonly KnowledgeProfile[] = ["project", "literature", "hybrid"];
const DEPOSIT_MODES: readonly KnowledgeDepositMode[] = ["run-only", "verified", "rich"];
const SUBAGENT_POLICIES: readonly KnowledgeSubagentPolicy[] = ["none", "read-local"];
const REVIEW_MODES: readonly KnowledgeReviewMode[] = ["automatic", "strict"];

/** `~` expansion and absolute resolution; relative settings are relative to the home directory. */
export function expandPath(value: string): string {
	return expandHomePath(value);
}

const text = (value: unknown): string | null =>
	typeof value === "string" && value.trim() ? value.trim() : null;

function parseEnabled(envValue: unknown, ownValue: unknown): boolean {
	const raw = text(envValue)?.toLowerCase();
	if (raw === "0" || raw === "false" || raw === "off") return false;
	if (raw === "1" || raw === "true" || raw === "on") return true;
	return typeof ownValue === "boolean" ? ownValue : true;
}

function choice<T extends string>(name: string, value: unknown, allowed: readonly T[], fallback: T): T {
	if (value === undefined || value === null || value === "") return fallback;
	if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
	throw new Error(`${SETTINGS_KEY}.${name} must be one of: ${allowed.join(", ")}`);
}

/** Resolve settings with precedence environment > project settings > global settings > default. */
export function resolveKnowledgeSettings(source: KnowledgeSettingsSource): KnowledgeSettings {
	const env = source.env ?? process.env;
	const raw = source.settings();
	const root = isRecord(raw) ? raw : {};
	const own = isRecord(root[SETTINGS_KEY]) ? root[SETTINGS_KEY] : {};
	const legacy: string[] = [];
	const pick = (key: string, envName: string, legacyName?: string): unknown => {
		const fromEnv = text(env[envName]);
		if (fromEnv) return fromEnv;
		if (own[key] !== undefined) return own[key];
		return pickSettingWithLegacy({ env, settings: {}, key, envName, legacyName, legacy });
	};
	const enabled = parseEnabled(env.PI_KNOWLEDGE_ENABLED, own.enabled);
	const dir = text(pick("dir", "PI_KNOWLEDGE_DIR"));
	const researchRoot = text(pick("researchRoot", "PI_KNOWLEDGE_RESEARCH_ROOT", LEGACY.researchRoot));
	// Kept even when `dir` is set: a host that moved the Vault into settings still owes the one-time
	// copy of the old state (review records, topic memory, plans); only the Vault lookup yields to `dir`.
	const legacyStateDir = text(env[LEGACY.stateDir]) ? expandPath(String(env[LEGACY.stateDir])) : null;
	if (legacyStateDir) legacy.push(LEGACY.stateDir);
	return {
		enabled,
		dir: enabled && dir ? expandPath(dir) : null,
		reviewMode: choice(
			"reviewMode",
			pick("reviewMode", "PI_KNOWLEDGE_REVIEW_MODE", LEGACY.reviewMode),
			REVIEW_MODES,
			"automatic",
		),
		researchRoot: researchRoot ? expandPath(researchRoot) : null,
		profile: choice("profile", pick("profile", "PI_KNOWLEDGE_PROFILE"), PROFILES, "hybrid"),
		depositMode: choice(
			"depositMode",
			pick("depositMode", "PI_KNOWLEDGE_DEPOSIT_MODE"),
			DEPOSIT_MODES,
			"verified",
		),
		subagentPolicy: choice(
			"subagentPolicy",
			pick("subagentPolicy", "PI_KNOWLEDGE_SUBAGENT_POLICY"),
			SUBAGENT_POLICIES,
			"read-local",
		),
		specialists: own.specialists,
		semantic: own.semantic,
		specialistModel: text(pick("specialistModel", "PI_KNOWLEDGE_SPECIALIST_MODEL")),
		legacy,
		legacyStateDir,
	};
}

/** The package data directory under Pi's agent directory (convention §2). */
export function knowledgeDataDirectory(agentDir: string): string {
	return join(agentDir, SETTINGS_KEY);
}

/**
 * Pi's agent directory as `getAgentDir()` resolves it (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`).
 * The bundles never import the Pi runtime, so they work when a host imports them directly.
 */
export function defaultAgentDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return resolvePiAgentDir(env);
}
