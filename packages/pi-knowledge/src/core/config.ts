import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
	defaultAgentDirectory,
	type KnowledgeSettings,
	type KnowledgeSettingsSource,
	knowledgeDataDirectory,
	resolveKnowledgeSettings,
} from "./settings.js";

export type KnowledgeProfile = "project" | "literature" | "hybrid";
export type KnowledgeDepositMode = "run-only" | "verified" | "rich";
export type KnowledgeSubagentPolicy = "none" | "read-local";

/**
 * The Vault selected by `pi-knowledge.dir`, derived from settings on every read. `revision` is a
 * digest of the bound settings, so any change to them is a different revision.
 */
export interface KnowledgeBinding {
	version: 1;
	vault: string;
	vaultId: string;
	revision: number;
	profile: KnowledgeProfile;
	depositMode: KnowledgeDepositMode;
	subagentPolicy: KnowledgeSubagentPolicy;
	updatedAt: string;
}

export interface ReadKnowledgeBindingOptions {
	fresh?: boolean;
}

type BindingOperation<T> = () => T | Promise<T>;

/** Mutable state owned by one runtime, so two Pi hosts never share binding context. */
export interface KnowledgeConfigState {
	local: AsyncLocalStorage<KnowledgeBinding>;
}

export interface KnowledgeConfigApi {
	/** Package data directory (`<agentDir>/pi-knowledge`); never the Vault. */
	knowledgeDirectory(): string | null;
	projectIdentity: typeof projectIdentity;
	settings(): KnowledgeSettings;
	readKnowledgeBinding(options?: ReadKnowledgeBindingOptions): Promise<KnowledgeBinding | null>;
	withKnowledgeBinding<T>(binding: KnowledgeBinding, operation: BindingOperation<T>): Promise<T>;
}

export function createKnowledgeConfigState(): KnowledgeConfigState {
	return { local: new AsyncLocalStorage<KnowledgeBinding>() };
}

function errorCode(error: unknown): unknown {
	return error && typeof error === "object" && "code" in error
		? (error as { code?: unknown }).code
		: undefined;
}

/** Derive a stable, filesystem-safe project identity when the workspace has no configured slug. */
export function projectIdentity(cwd: string, configured?: unknown): string {
	if (typeof configured === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(configured)) return configured;
	const path = resolve(cwd);
	const stem =
		basename(path)
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 40) || "project";
	return `${stem}-${createHash("sha256").update(path).digest("hex").slice(0, 10)}`;
}

/** Same identity the former binding.json carried: sha256 of the real path, 24 hex characters. */
export function vaultIdentity(vault: string): string {
	return createHash("sha256").update(vault).digest("hex").slice(0, 24);
}

/** Read the Vault path recorded by an old Drone application-state directory (DRONE_KNOWLEDGE_DIR). */
async function legacyVault(stateDir: string): Promise<string | null> {
	let value: unknown;
	try {
		value = JSON.parse((await readFile(join(stateDir, "binding.json"), "utf8")).replace(/^\uFEFF/, ""));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return null;
		throw new Error(
			`Legacy knowledge binding cannot be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const vault = value && typeof value === "object" ? (value as { vault?: unknown }).vault : undefined;
	if (typeof vault !== "string" || !isAbsolute(vault))
		throw new Error("Legacy knowledge binding has no absolute vault");
	return vault;
}

/** Positive safe integer that changes whenever the bound Vault or its binding settings change. */
export function bindingRevision(parts: readonly string[]): number {
	return (
		Number.parseInt(createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12), 16) + 1
	);
}

async function bindingFromSettings(settings: KnowledgeSettings): Promise<KnowledgeBinding | null> {
	const configured =
		settings.dir ?? (settings.legacyStateDir ? await legacyVault(settings.legacyStateDir) : null);
	if (!configured) return null;
	let vault: string;
	try {
		vault = await realpath(configured);
	} catch (error) {
		if (errorCode(error) === "ENOENT")
			throw new Error(`Configured knowledge Vault does not exist: ${configured}`);
		throw error;
	}
	return {
		version: 1,
		vault,
		vaultId: vaultIdentity(vault),
		revision: bindingRevision([vault, settings.profile, settings.depositMode, settings.subagentPolicy]),
		profile: settings.profile,
		depositMode: settings.depositMode,
		subagentPolicy: settings.subagentPolicy,
		updatedAt: new Date(0).toISOString(),
	};
}

/** Settings from the environment only; used when no Pi settings object is available. */
export const environmentSettings: KnowledgeSettingsSource = { settings: () => ({}) };

/**
 * Bind a runtime to a fixed data directory and a live settings source. Settings are read on each
 * binding read, so a changed `pi-knowledge.dir` is visible to the next turn.
 */
export function createKnowledgeConfigApi(
	state: KnowledgeConfigState = createKnowledgeConfigState(),
	directory: string | null = knowledgeDataDirectory(defaultAgentDirectory()),
	source: KnowledgeSettingsSource = environmentSettings,
): KnowledgeConfigApi {
	if (directory !== null && !isAbsolute(directory)) throw new Error("Knowledge directory must be absolute");
	const fixedDirectory = directory === null ? null : resolve(directory);
	const settings = () => resolveKnowledgeSettings(source);
	async function readKnowledgeBinding({ fresh = false }: ReadKnowledgeBindingOptions = {}) {
		if (!fresh && state.local.getStore()) return state.local.getStore() ?? null;
		return bindingFromSettings(settings());
	}
	return {
		knowledgeDirectory: () => fixedDirectory,
		projectIdentity,
		settings,
		readKnowledgeBinding,
		async withKnowledgeBinding(binding, operation) {
			const current = await readKnowledgeBinding({ fresh: true });
			if (!binding || current?.vaultId !== binding.vaultId || current?.revision !== binding.revision)
				throw new Error("Knowledge binding changed; start a new turn before reading or writing");
			return state.local.run(binding, operation);
		},
	};
}

// 0.2 compatibility: module-level APIs read the environment-selected Vault and the default data
// directory. Remove with the module facades in pi-knowledge 3.0.
const defaultApi = createKnowledgeConfigApi();
export const knowledgeDirectory = (): string | null => knowledgeDataDirectory(defaultAgentDirectory());
export const readKnowledgeBinding = (options?: ReadKnowledgeBindingOptions) =>
	defaultApi.readKnowledgeBinding(options);
export const withKnowledgeBinding = <T>(binding: KnowledgeBinding, operation: BindingOperation<T>) =>
	defaultApi.withKnowledgeBinding(binding, operation);
