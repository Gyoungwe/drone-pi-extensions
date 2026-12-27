import { existsSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIdentity } from "./context.js";
import {
	CORE_PROFILE_FILE,
	CORE_PROFILE_MAX_GLOBAL,
	CORE_PROFILE_MAX_PROJECT,
	mergeCoreProfiles,
	readCoreProfileFromDir,
} from "./core-profile.js";
import { contentHash, isActiveEntry, listMemoryDir, type MemoryFile, sortEntries } from "./entries.js";
import { DURABLE_MEMORY_MARKER, escapePromptTags } from "./guard.js";
import { type MemoryLocation, MIGRATION_MARKER, memoryDirs } from "./locations.js";
import { readRevisions } from "./revisions.js";

export { DURABLE_MEMORY_MARKER };
export const MAX_PROJECT_INDEX_LINES = 150;
export const MAX_GLOBAL_INDEX_LINES = 50;
export const DEFAULT_BULK_MEMORY_MAX_CHARS = Number.MAX_SAFE_INTEGER;
/** Hysteresis for `project`/`reference` bodies: switch to an index above HIGH, back to full below LOW. */
export const TIER_HIGH_WATER_CHARS = 6000;
export const TIER_LOW_WATER_CHARS = 4500;

/** `full` = every body inline; `index` = `project`/`reference` shown as safe one-line index rows. */
export type MemoryTierMode = "full" | "index";

export interface MemoryTierOptions {
	highWater?: number;
	lowWater?: number;
	/** The mode of the previous snapshot of the same session: decides the band between LOW and HIGH. */
	previous?: MemoryTierMode;
}

export interface MemoryBulkPromptOptions {
	maxChars?: number;
	tier?: MemoryTierOptions;
}

export interface MemoryBulkSnapshot {
	readonly text: string;
	readonly files: readonly string[];
	readonly tier: MemoryTierMode;
}

const HEAVY_TYPES = new Set(["project", "reference"]);

/** Read-only: before the first full-entry session copies the 0.x directory, show the old one. */
export function readableMemoryDir(location: MemoryLocation): string {
	const { dir, legacy } = memoryDirs(location);
	return existsSync(join(dir, MIGRATION_MARKER)) || !existsSync(legacy) ? dir : legacy;
}

function clip(title: string, lines: string[], max: number): string[] {
	if (!lines.length) return [];
	const shown = lines.slice(0, max);
	const more = lines.length > shown.length ? `\n… ${lines.length - shown.length} more` : "";
	return [`${title}\n${shown.join("\n")}${more}`];
}

/** With a bot identity the global layer shows that bot's, the user's and author-less entries. */
export function isOwnedGlobalEntry(identity: MemoryIdentity | null, author?: string): boolean {
	return !identity || !author || author === identity.author || author === "user";
}

function metaOf(entry: MemoryFile): string {
	const meta: string[] = [`type: ${entry.type}`, `file: ${escapePromptTags(entry.file)}`];
	if (entry.host) meta.push(`host: ${escapePromptTags(entry.host)}`);
	if (entry.author) meta.push(`author: ${escapePromptTags(entry.author)}`);
	if (entry.claim) meta.push(`claim: ${entry.claim}`);
	if (entry.sentAt) meta.push(`sentAt: ${escapePromptTags(entry.sentAt)}`);
	if (entry.eventOrDueDate) meta.push(`eventOrDueDate: ${escapePromptTags(entry.eventOrDueDate)}`);
	if (entry.completedAt) meta.push(`completedAt: ${escapePromptTags(entry.completedAt)}`);
	return meta.join(", ");
}

const badgeOf = (unverified: boolean) => (unverified ? " [unverified: written outside pi-core]" : "");

function formatBulkEntry(entry: MemoryFile, unverified: boolean): string {
	const parts = [`#### ${escapePromptTags(entry.name)} (${metaOf(entry)})${badgeOf(unverified)}`];
	if (entry.description) parts.push(`_${escapePromptTags(entry.description)}_`);
	if (entry.sources && entry.sources.length > 0) {
		const refs = entry.sources.map((s) =>
			s.label
				? `${s.kind}:${escapePromptTags(s.ref)} (${escapePromptTags(s.label)})`
				: `${s.kind}:${escapePromptTags(s.ref)}`,
		);
		parts.push(`Sources: ${refs.join("; ")}`);
	}
	if (entry.body) parts.push(escapePromptTags(entry.body));
	return parts.join("\n");
}

/** One escaped index row generated from the parsed entry, never from the on-disk `MEMORY.md`. */
function safeIndexLine(entry: MemoryFile, unverified = false): string {
	const description = entry.description ? ` — ${escapePromptTags(entry.description)}` : "";
	return `- ${escapePromptTags(entry.name)} (${metaOf(entry)})${description}${badgeOf(unverified)}`;
}

function recordedHashesIn(dir: string): Map<string, string | null> {
	const hashes = new Map<string, string | null>();
	for (const row of readRevisions(dir)) hashes.set(row.file, row.afterHash);
	return hashes;
}

interface Rendered {
	readonly entry: MemoryFile;
	readonly full: string;
	readonly index: string;
}

function renderLayer(entries: readonly MemoryFile[], dir: string): Rendered[] {
	const recorded = recordedHashesIn(dir);
	return entries.map((entry) => {
		const unverified = !recorded.has(entry.file) || recorded.get(entry.file) !== contentHash(entry.text);
		return { entry, full: formatBulkEntry(entry, unverified), index: safeIndexLine(entry, unverified) };
	});
}

/** Pure hysteresis: above HIGH → index, below-or-at LOW → full, in between keep the previous mode. */
export function decideTierMode(heavyChars: number, tier: MemoryTierOptions = {}): MemoryTierMode {
	const high = Math.max(1, Math.floor(tier.highWater ?? TIER_HIGH_WATER_CHARS));
	const low = Math.min(high, Math.max(0, Math.floor(tier.lowWater ?? TIER_LOW_WATER_CHARS)));
	if (heavyChars > high) return "index";
	if (heavyChars <= low) return "full";
	return tier.previous ?? "full";
}

interface BulkRenderState {
	blocks: string[];
	used: number;
	rendered: number;
	omitted: number;
	stopped: boolean;
	maxChars: number;
}

function appendSection(state: BulkRenderState, heading: string, items: readonly string[]): void {
	if (items.length === 0) return;
	if (state.stopped) {
		state.omitted += items.length;
		return;
	}
	const parts: string[] = [heading];
	let sectionUsed = 2 + heading.length;
	for (let i = 0; i < items.length; i += 1) {
		const formatted = items[i];
		const addition = 2 + formatted.length;
		if (state.used + sectionUsed + addition > state.maxChars) {
			if (state.rendered === 0) {
				const budgetLeft = Math.max(64, state.maxChars - state.used - sectionUsed - 80);
				parts.push(`${formatted.slice(0, budgetLeft)}…`);
				state.rendered += 1;
				state.omitted += items.length - i - 1;
			} else {
				state.omitted += items.length - i;
			}
			state.stopped = true;
			break;
		}
		parts.push(formatted);
		sectionUsed += addition;
		state.rendered += 1;
	}
	if (parts.length > 1) {
		state.blocks.push(parts.join("\n\n"));
		state.used += sectionUsed;
	}
}

/** Returns true only when the explicit durable-memory marker is already present in the prompt. */
export function hasDurableMemorySection(systemPrompt: string): boolean {
	return systemPrompt.includes(DURABLE_MEMORY_MARKER);
}

function layerEntries(identity: MemoryIdentity | null, projectDir: string, globalDir: string) {
	const access = identity?.access ?? {};
	const project =
		access.project === "off" ? [] : sortEntries(listMemoryDir(projectDir).filter(isActiveEntry));
	const global =
		access.global === "off"
			? []
			: sortEntries(
					listMemoryDir(globalDir).filter(
						(entry) => isActiveEntry(entry) && isOwnedGlobalEntry(identity, entry.author),
					),
				);
	return { project, global };
}

function itemsFor(rendered: readonly Rendered[], mode: MemoryTierMode): string[] {
	const full = rendered.filter((r) => mode === "full" || !HEAVY_TYPES.has(r.entry.type)).map((r) => r.full);
	const indexed = rendered
		.filter((r) => mode === "index" && HEAVY_TYPES.has(r.entry.type))
		.map((r) => r.index);
	if (!indexed.length) return full;
	return [...full, `Index (bodies: memory_save action "read" with file, or "list"):\n${indexed.join("\n")}`];
}

const CORE_PROFILE_TOOL_HINT =
	'Memory tool: use memory_save (action "list"/"read") for full project & long-term memories.';

function renderCoreProfileSnapshot(
	projectDir: string,
	globalDir: string,
	identity: MemoryIdentity | null,
	tier: MemoryTierMode,
): MemoryBulkSnapshot | null {
	const access = identity?.access ?? {};
	const projectItems =
		access.project === "off" ? [] : readCoreProfileFromDir(projectDir, CORE_PROFILE_MAX_PROJECT).items;
	const globalItems =
		access.global === "off" ? [] : readCoreProfileFromDir(globalDir, CORE_PROFILE_MAX_GLOBAL).items;
	const merged = mergeCoreProfiles(globalItems, projectItems);
	if (merged.length === 0) return null;
	const lines = merged.map((item) => {
		const tag = item.locked ? `${item.category}, locked` : item.category;
		return `- [${escapePromptTags(tag)}] ${escapePromptTags(item.text)}`;
	});
	const files: string[] = [];
	if (projectItems.length > 0) files.push(join(projectDir, CORE_PROFILE_FILE));
	if (globalItems.length > 0) files.push(join(globalDir, CORE_PROFILE_FILE));
	const header = `${DURABLE_MEMORY_MARKER}\n## Core Profile (${merged.length} ${merged.length === 1 ? "item" : "items"})`;
	return {
		text: `${header}\n${lines.join("\n")}\n\n${CORE_PROFILE_TOOL_HINT}`,
		files,
		tier,
	};
}

/**
 * Static Prefix memory snapshot for the system prompt:
 * - When Layer 0 `core-profile.md` has items, renders the lean merged Core Profile (<=30 lines,
 *   <=500 tokens) + 1-line tool hint.
 * - On legacy setups with an empty Core Profile, falls back to the tiered Layer 1 snapshot.
 */
export function renderMemoryBulkSnapshot(
	projectPath: string,
	globalDir: string | null,
	identity: MemoryIdentity | null,
	options?: MemoryBulkPromptOptions,
): MemoryBulkSnapshot {
	const projectDir = readableMemoryDir({ layer: "project", projectPath });
	const resolvedGlobalDir = readableMemoryDir({ layer: "global", globalDir });
	const initialTier = options?.tier ? decideTierMode(0, options.tier) : "full";
	const coreSnapshot = renderCoreProfileSnapshot(projectDir, resolvedGlobalDir, identity, initialTier);
	if (coreSnapshot) return coreSnapshot;
	const { project, global } = layerEntries(identity, projectDir, resolvedGlobalDir);
	const total = project.length + global.length;
	if (total === 0) return { text: "", files: [], tier: initialTier };

	const projectRendered = renderLayer(project, projectDir);
	const globalRendered = renderLayer(global, resolvedGlobalDir);
	const heavyChars = [...projectRendered, ...globalRendered]
		.filter((r) => HEAVY_TYPES.has(r.entry.type))
		.reduce((sum, r) => sum + r.full.length + 2, 0);
	// Tiering is opt-in per caller: the session prompt cache always passes `tier`; plain library
	// callers (`memoryBulkPrompt` without options) keep the full, budget-free block.
	const tier = options?.tier ? decideTierMode(heavyChars, options.tier) : "full";

	const requestedMax = options?.maxChars;
	const maxChars = Math.max(
		256,
		typeof requestedMax === "number" && Number.isFinite(requestedMax)
			? Math.floor(requestedMax)
			: DEFAULT_BULK_MEMORY_MAX_CHARS,
	);
	const header = `${DURABLE_MEMORY_MARKER}\n## Durable Memory (${total} ${total === 1 ? "entry" : "entries"})`;
	const state: BulkRenderState = {
		blocks: [header],
		used: header.length,
		rendered: 0,
		omitted: 0,
		stopped: false,
		maxChars,
	};
	appendSection(state, "### Project memory", itemsFor(projectRendered, tier));
	appendSection(state, "### Global memory", itemsFor(globalRendered, tier));
	if (state.omitted > 0) {
		state.blocks.push(
			`… ${state.omitted} more memory ${state.omitted === 1 ? "entry" : "entries"} omitted (budget ${maxChars} chars).`,
		);
	}
	const files = [
		...project.map((entry) => join(projectDir, entry.file)),
		...global.map((entry) => join(resolvedGlobalDir, entry.file)),
	];
	return { text: state.blocks.join("\n\n"), files, tier };
}

/** The bulk durable memory block for the system prompt (see `renderMemoryBulkSnapshot`). */
export function memoryBulkPrompt(
	projectPath: string,
	globalDir: string | null,
	identity: MemoryIdentity | null,
	options?: MemoryBulkPromptOptions,
): string {
	return renderMemoryBulkSnapshot(projectPath, globalDir, identity, options).text;
}

/**
 * The memory index for the system prompt (titles only; bodies via memory_save action "read").
 * Generated from the parsed active entries, never from `MEMORY.md`, with every field escaped.
 */
export function memoryIndexPrompt(
	projectPath: string,
	globalDir: string | null,
	identity: MemoryIdentity | null,
): string {
	const { project, global } = layerEntries(
		identity,
		readableMemoryDir({ layer: "project", projectPath }),
		readableMemoryDir({ layer: "global", globalDir }),
	);
	return [
		...clip(
			'Project memory (memory_save action "read", layer "project"):',
			project.map((entry) => safeIndexLine(entry)),
			MAX_PROJECT_INDEX_LINES,
		),
		...clip(
			'Global memory (memory_save action "read", layer "global"):',
			global.map((entry) => safeIndexLine(entry)),
			MAX_GLOBAL_INDEX_LINES,
		),
	].join("\n\n");
}
