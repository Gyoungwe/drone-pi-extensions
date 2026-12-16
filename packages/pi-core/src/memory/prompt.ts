import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIdentity } from "./context.js";
import {
	contentHash,
	indexLine,
	listMemoryDir,
	MEMORY_INDEX,
	type MemoryFile,
	sortEntries,
} from "./entries.js";
import { DURABLE_MEMORY_MARKER, escapePromptTags } from "./guard.js";
import { type MemoryLocation, MIGRATION_MARKER, memoryDirs } from "./locations.js";
import { readRevisions } from "./revisions.js";

export { DURABLE_MEMORY_MARKER };
export const MAX_PROJECT_INDEX_LINES = 150;
export const MAX_GLOBAL_INDEX_LINES = 50;
export const DEFAULT_BULK_MEMORY_MAX_CHARS = Number.MAX_SAFE_INTEGER;

export interface MemoryBulkPromptOptions {
	maxChars?: number;
}

export interface MemoryBulkSnapshot {
	readonly text: string;
	readonly files: readonly string[];
}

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

function isOwnedGlobalEntry(identity: MemoryIdentity | null, author?: string): boolean {
	return !identity || !author || author === identity.author || author === "user";
}

function formatBulkEntry(entry: MemoryFile, unverified: boolean): string {
	const meta: string[] = [`type: ${entry.type}`, `file: ${escapePromptTags(entry.file)}`];
	if (entry.author) meta.push(`author: ${escapePromptTags(entry.author)}`);
	if (entry.claim) meta.push(`claim: ${entry.claim}`);
	const badge = unverified ? " [unverified: written outside pi-core]" : "";
	const parts = [`#### ${escapePromptTags(entry.name)} (${meta.join(", ")})${badge}`];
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

function recordedHashesIn(dir: string): Map<string, string | null> {
	const hashes = new Map<string, string | null>();
	for (const row of readRevisions(dir)) hashes.set(row.file, row.afterHash);
	return hashes;
}

interface BulkRenderState {
	blocks: string[];
	used: number;
	rendered: number;
	omitted: number;
	stopped: boolean;
	maxChars: number;
}

function appendSection(
	state: BulkRenderState,
	heading: string,
	entries: readonly MemoryFile[],
	recordedHashes: ReadonlyMap<string, string | null>,
): void {
	if (entries.length === 0) return;
	if (state.stopped) {
		state.omitted += entries.length;
		return;
	}
	const parts: string[] = [heading];
	let sectionUsed = 2 + heading.length;
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		const unverified =
			!recordedHashes.has(entry.file) || recordedHashes.get(entry.file) !== contentHash(entry.text);
		const formatted = formatBulkEntry(entry, unverified);
		const addition = 2 + formatted.length;
		if (state.used + sectionUsed + addition > state.maxChars) {
			if (state.rendered === 0) {
				const budgetLeft = Math.max(64, state.maxChars - state.used - sectionUsed - 80);
				parts.push(`${formatted.slice(0, budgetLeft)}…`);
				state.rendered += 1;
				state.omitted += entries.length - i - 1;
			} else {
				state.omitted += entries.length - i;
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

/**
 * Bulk durable memory snapshot for the system prompt along with the exact entry file paths included.
 */
export function renderMemoryBulkSnapshot(
	projectPath: string,
	globalDir: string | null,
	identity: MemoryIdentity | null,
	options?: MemoryBulkPromptOptions,
): MemoryBulkSnapshot {
	const access = identity?.access ?? {};
	const active = (entry: MemoryFile) =>
		!entry.sources?.some((s) => s.kind === "note" && s.ref.startsWith("sqlite:") && s.label === "promoted");
	const projectDir = readableMemoryDir({ layer: "project", projectPath });
	const resolvedGlobalDir = readableMemoryDir({ layer: "global", globalDir });
	const projectEntries =
		access.project === "off" ? [] : sortEntries(listMemoryDir(projectDir).filter(active));
	const globalEntries =
		access.global === "off"
			? []
			: sortEntries(
					listMemoryDir(resolvedGlobalDir).filter(
						(entry) => active(entry) && isOwnedGlobalEntry(identity, entry.author),
					),
				);
	const total = projectEntries.length + globalEntries.length;
	if (total === 0) return { text: "", files: [] };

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
	appendSection(state, "### Project memory", projectEntries, recordedHashesIn(projectDir));
	appendSection(state, "### Global memory", globalEntries, recordedHashesIn(resolvedGlobalDir));
	if (state.omitted > 0) {
		state.blocks.push(
			`… ${state.omitted} more memory ${state.omitted === 1 ? "entry" : "entries"} omitted (budget ${maxChars} chars).`,
		);
	}
	const files = [
		...projectEntries.map((entry) => join(projectDir, entry.file)),
		...globalEntries.map((entry) => join(resolvedGlobalDir, entry.file)),
	];
	return { text: state.blocks.join("\n\n"), files };
}

/**
 * Bulk durable memory block for the system prompt: reads all permitted project and global entries
 * with titles, metadata and full bodies in one block, optionally bounded by the caller.
 */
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
 * With a bot identity the global layer shows that bot's, the user's and author-less entries.
 */
export function memoryIndexPrompt(
	projectPath: string,
	globalDir: string | null,
	identity: MemoryIdentity | null,
): string {
	const access = identity?.access ?? {};
	const project = readableMemoryDir({ layer: "project", projectPath });
	const projectLines =
		access.project === "off" || !existsSync(join(project, MEMORY_INDEX))
			? []
			: readFileSync(join(project, MEMORY_INDEX), "utf8")
					.split(/\r?\n/)
					.filter((line) => line.startsWith("- "));
	const globalLines =
		access.global === "off"
			? []
			: sortEntries(
					listMemoryDir(readableMemoryDir({ layer: "global", globalDir })).filter((entry) =>
						isOwnedGlobalEntry(identity, entry.author),
					),
				).map(indexLine);
	return [
		...clip(
			'Project memory (memory_save action "read", layer "project"):',
			projectLines,
			MAX_PROJECT_INDEX_LINES,
		),
		...clip(
			'Global memory (memory_save action "read", layer "global"):',
			globalLines,
			MAX_GLOBAL_INDEX_LINES,
		),
	].join("\n\n");
}
