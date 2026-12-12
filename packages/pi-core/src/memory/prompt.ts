import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIdentity } from "./context.js";
import { indexLine, listMemoryDir, MEMORY_INDEX, type MemoryFile, sortEntries } from "./entries.js";
import { type MemoryLocation, MIGRATION_MARKER, memoryDirs } from "./locations.js";

export const MAX_PROJECT_INDEX_LINES = 150;
export const MAX_GLOBAL_INDEX_LINES = 50;
export const DURABLE_MEMORY_MARKER = "<!-- drone:durable-memory -->";
export const DEFAULT_BULK_MEMORY_MAX_CHARS = Number.MAX_SAFE_INTEGER;

export interface MemoryBulkPromptOptions {
	maxChars?: number;
}

/** Read-only: before the first full-entry session copies the 0.x directory, show the old one. */
function readableDir(location: MemoryLocation): string {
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

function formatBulkEntry(entry: MemoryFile): string {
	const meta: string[] = [`type: ${entry.type}`, `file: ${entry.file}`];
	if (entry.author) meta.push(`author: ${entry.author}`);
	if (entry.claim) meta.push(`claim: ${entry.claim}`);
	const parts = [`#### ${entry.name} (${meta.join(", ")})`];
	if (entry.description) parts.push(`_${entry.description}_`);
	if (entry.sources && entry.sources.length > 0) {
		const refs = entry.sources.map((s) =>
			s.label ? `${s.kind}:${s.ref} (${s.label})` : `${s.kind}:${s.ref}`,
		);
		parts.push(`Sources: ${refs.join("; ")}`);
	}
	if (entry.body) parts.push(entry.body);
	return parts.join("\n");
}

interface BulkRenderState {
	blocks: string[];
	used: number;
	rendered: number;
	omitted: number;
	stopped: boolean;
	maxChars: number;
}

function appendSection(state: BulkRenderState, heading: string, entries: readonly MemoryFile[]): void {
	if (entries.length === 0) return;
	if (state.stopped) {
		state.omitted += entries.length;
		return;
	}
	const parts: string[] = [heading];
	let sectionUsed = 2 + heading.length;
	for (let i = 0; i < entries.length; i += 1) {
		const formatted = formatBulkEntry(entries[i]);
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

const HOST_DURABLE_MEMORY_HEADING_RE = /(?:^|\r?\n)# 长期记忆/u;

/** Returns true when a host or another entry has already injected durable memory into the prompt. */
export function hasDurableMemorySection(systemPrompt: string): boolean {
	return (
		systemPrompt.includes(DURABLE_MEMORY_MARKER) ||
		systemPrompt.includes("## Durable Memory") ||
		HOST_DURABLE_MEMORY_HEADING_RE.test(systemPrompt)
	);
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
	const access = identity?.access ?? {};
	const active = (entry: MemoryFile) =>
		!entry.sources?.some((s) => s.kind === "note" && s.ref.startsWith("sqlite:") && s.label === "promoted");
	const projectEntries =
		access.project === "off"
			? []
			: sortEntries(listMemoryDir(readableDir({ layer: "project", projectPath })).filter(active));
	const globalEntries =
		access.global === "off"
			? []
			: sortEntries(
					listMemoryDir(readableDir({ layer: "global", globalDir })).filter(
						(entry) => active(entry) && isOwnedGlobalEntry(identity, entry.author),
					),
				);
	const total = projectEntries.length + globalEntries.length;
	if (total === 0) return "";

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
	appendSection(state, "### Project memory", projectEntries);
	appendSection(state, "### Global memory", globalEntries);
	if (state.omitted > 0) {
		state.blocks.push(
			`… ${state.omitted} more memory ${state.omitted === 1 ? "entry" : "entries"} omitted (budget ${maxChars} chars).`,
		);
	}
	return state.blocks.join("\n\n");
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
	const project = readableDir({ layer: "project", projectPath });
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
					listMemoryDir(readableDir({ layer: "global", globalDir })).filter((entry) =>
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
