import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contentHash } from "./entries.js";
import { atomicWrite } from "./files.js";

/** Bounded per-directory revision log (`.history.jsonl`, newest last). The oldest entries drop off. */
export const HISTORY_FILE = ".history.jsonl";
export const MAX_REVISIONS = 200;

export type RevisionAction = "save" | "forget" | "undo";

export interface MemoryRevision {
	v: 1;
	id: number;
	at: string;
	/** Who made the change: `bot:<id>`, `user`, or null (no identity). */
	actor: string | null;
	action: RevisionAction;
	file: string;
	before: string | null;
	after: string | null;
	beforeHash: string | null;
	afterHash: string | null;
	undoOf?: number;
}

const hashOf = (text: string | null) => (text === null ? null : contentHash(text));

function isRevision(value: unknown): value is MemoryRevision {
	const row = value as Partial<MemoryRevision> | null;
	return row?.v === 1 && Number.isInteger(row.id) && typeof row.file === "string";
}

export function readRevisions(dir: string): MemoryRevision[] {
	const path = join(dir, HISTORY_FILE);
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as unknown)
		.filter(isRevision);
}

export function recordRevision(
	dir: string,
	change: Pick<MemoryRevision, "actor" | "action" | "file" | "before" | "after" | "undoOf">,
): MemoryRevision {
	mkdirSync(dir, { recursive: true });
	const rows = readRevisions(dir);
	const revision: MemoryRevision = {
		v: 1,
		id: (rows.at(-1)?.id ?? 0) + 1,
		at: new Date().toISOString(),
		actor: change.actor,
		action: change.action,
		file: change.file,
		before: change.before,
		after: change.after,
		beforeHash: hashOf(change.before),
		afterHash: hashOf(change.after),
		...(change.undoOf ? { undoOf: change.undoOf } : {}),
	};
	const kept = [...rows, revision].slice(-MAX_REVISIONS);
	atomicWrite(join(dir, HISTORY_FILE), `${kept.map((row) => JSON.stringify(row)).join("\n")}\n`);
	return revision;
}

/** Changed outside pi-core: the file no longer matches what its last recorded revision wrote. */
export function externallyModified(
	dir: string,
	file: string,
	text: string | null,
	rows = readRevisions(dir),
): boolean {
	let last: MemoryRevision | undefined;
	for (let i = rows.length - 1; i >= 0; i--) {
		if (rows[i]?.file === file) {
			last = rows[i];
			break;
		}
	}
	return !!last && last.afterHash !== hashOf(text);
}

/**
 * Protected from non-user overwrite/forget: any `actor === "user"` revision in `.history.jsonl`,
 * external hand edits, or an existing file with no revision history (unknown origin / rolled out).
 */
export function isUserProtected(
	dir: string,
	file: string,
	text: string | null,
	rows = readRevisions(dir),
): boolean {
	if (text === null) return false;
	const lowered = file.toLowerCase();
	let hasAny = false;
	let last: MemoryRevision | undefined;
	for (const row of rows) {
		if (row.file.toLowerCase() !== lowered) continue;
		if (row.actor === "user") return true;
		if (row.file === file) {
			hasAny = true;
			last = row;
		}
	}
	if (!hasAny) return true;
	return last !== undefined && last.afterHash !== hashOf(text);
}

/** Highest revision id written by `actor === "user"` in `dir`, or 0 when none is recorded. */
export function latestUserRevisionId(dir: string, rows = readRevisions(dir)): number {
	let maxId = 0;
	for (const row of rows) {
		if (row.actor === "user" && row.id > maxId) maxId = row.id;
	}
	return maxId;
}
