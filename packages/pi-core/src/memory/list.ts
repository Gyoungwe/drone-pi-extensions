import {
	contentHash,
	isActiveEntry,
	listMemoryDir,
	type MemoryFile,
	type MemoryType,
	sortEntries,
} from "./entries.js";
import { isUserProtected, readRevisions } from "./revisions.js";

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 50;

/** One active entry as `memory_save(action:"list")` and `listMemorySummaries` return it (no body). */
export interface MemorySummary {
	file: string;
	name: string;
	description: string;
	type: MemoryType;
	host: string | null;
	author: string | null;
	claim: "fact" | "judgment" | null;
	editedByUser: boolean;
	hash: string;
}

export interface MemorySummaryQuery {
	type?: MemoryType;
	host?: string;
	cursor?: number;
	limit?: number;
	/** Extra visibility filter (e.g. a bot only sees its own, the user's and author-less global entries). */
	visible?: (entry: MemoryFile) => boolean;
}

export interface MemorySummaryPage {
	total: number;
	cursor: number;
	nextCursor: number | null;
	entries: MemorySummary[];
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Paged, body-free listing of the active entries of one layer directory, in the same order the
 * prompt uses (type, then name). Archived (`promoted`) entries are never listed.
 */
export function listMemorySummaryPage(dir: string, query: MemorySummaryQuery = {}): MemorySummaryPage {
	const host = query.host?.trim().toLowerCase();
	const matches = sortEntries(
		listMemoryDir(dir).filter(
			(entry) =>
				isActiveEntry(entry) &&
				(!query.type || entry.type === query.type) &&
				(!host || entry.host?.toLowerCase() === host) &&
				(!query.visible || query.visible(entry)),
		),
	);
	const limit = clampInt(query.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
	const cursor = clampInt(query.cursor, 0, 0, matches.length);
	const rows = readRevisions(dir);
	const entries = matches.slice(cursor, cursor + limit).map((entry) => ({
		file: entry.file,
		name: entry.name,
		description: entry.description,
		type: entry.type,
		host: entry.host ?? null,
		author: entry.author ?? null,
		claim: entry.claim ?? null,
		editedByUser: isUserProtected(dir, entry.file, entry.text, rows),
		hash: contentHash(entry.text),
	}));
	const next = cursor + entries.length;
	return { total: matches.length, cursor, nextCursor: next < matches.length ? next : null, entries };
}
