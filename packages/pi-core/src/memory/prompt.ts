import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIdentity } from "./context.js";
import { indexLine, listMemoryDir, MEMORY_INDEX, sortEntries } from "./entries.js";
import { type MemoryLocation, MIGRATION_MARKER, memoryDirs } from "./locations.js";

export const MAX_PROJECT_INDEX_LINES = 150;
export const MAX_GLOBAL_INDEX_LINES = 50;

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
	const own = (author?: string) => !identity || !author || author === identity.author || author === "user";
	const globalLines =
		access.global === "off"
			? []
			: sortEntries(
					listMemoryDir(readableDir({ layer: "global", globalDir })).filter((entry) => own(entry.author)),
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
