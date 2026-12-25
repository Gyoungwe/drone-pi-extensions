import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contentHash, parseMemory } from "./entries.js";
import { assertSafeMemoryFile, atomicWrite } from "./files.js";
import { containsCredential } from "./guard.js";
import { withMemoryDirLock } from "./lock.js";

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
const PURGED_CREDENTIAL_PREFIX = "[purged: credential redacted sha256:";

export function isPurgedCredentialText(text: string | null): boolean {
	return Boolean(text?.startsWith(PURGED_CREDENTIAL_PREFIX) && text.endsWith("]"));
}

function redactIfCredential(text: string | null): { text: string | null; changed: boolean } {
	if (text === null || !containsCredential(text)) return { text, changed: false };
	const digest = contentHash(text).slice(0, 12);
	return { text: `${PURGED_CREDENTIAL_PREFIX}${digest}]`, changed: true };
}

function redactFileRows(
	rows: readonly MemoryRevision[],
	file: string,
): { rows: MemoryRevision[]; purgedFields: number } {
	const lowered = file.toLowerCase();
	let purgedFields = 0;
	const updated = rows.map((row) => {
		if (row.file.toLowerCase() !== lowered) return row;
		const before = redactIfCredential(row.before);
		const after = redactIfCredential(row.after);
		if (!before.changed && !after.changed) return row;
		if (before.changed) purgedFields += 1;
		if (after.changed) purgedFields += 1;
		return { ...row, before: before.text, after: after.text };
	});
	return { rows: updated, purgedFields };
}

function isRevision(value: unknown): value is MemoryRevision {
	const row = value as Partial<MemoryRevision> | null;
	return row?.v === 1 && Number.isInteger(row.id) && typeof row.file === "string";
}

export function readRevisions(dir: string): MemoryRevision[] {
	const path = join(dir, HISTORY_FILE);
	if (!existsSync(path)) return [];
	assertSafeMemoryFile(dir, HISTORY_FILE);
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as unknown)
		.filter(isRevision);
}

export function recordRevision(
	dir: string,
	change: Pick<MemoryRevision, "actor" | "action" | "file" | "before" | "after" | "undoOf">,
	options: { readonly purgeCredentials?: boolean } = {},
): MemoryRevision {
	return withMemoryDirLock(dir, () => {
		mkdirSync(dir, { recursive: true });
		const rows = readRevisions(dir);
		const revision: MemoryRevision = {
			v: 1,
			id: (rows.at(-1)?.id ?? 0) + 1,
			at: new Date().toISOString(),
			actor: change.actor,
			action: change.action,
			file: change.file,
			before: options.purgeCredentials ? redactIfCredential(change.before).text : change.before,
			after: options.purgeCredentials ? redactIfCredential(change.after).text : change.after,
			beforeHash: hashOf(change.before),
			afterHash: hashOf(change.after),
			...(change.undoOf ? { undoOf: change.undoOf } : {}),
		};
		const priorRows = options.purgeCredentials ? redactFileRows(rows, change.file).rows : rows;
		const kept = [...priorRows, revision].slice(-MAX_REVISIONS);
		atomicWrite(join(dir, HISTORY_FILE), `${kept.map((row) => JSON.stringify(row)).join("\n")}\n`);
		return revision;
	});
}

/**
 * Redact plaintext `before`/`after` values in `.history.jsonl` for `file` whenever they match
 * `guard.ts` credential rules, preserving `id`/`file`/`actor`/`beforeHash`/`afterHash` audit fields.
 */
export function purgeCredentialHistory(dir: string, file: string): number {
	return withMemoryDirLock(dir, () => {
		const rows = readRevisions(dir);
		if (rows.length === 0) return 0;
		const { rows: updated, purgedFields } = redactFileRows(rows, file);
		if (purgedFields > 0) {
			atomicWrite(join(dir, HISTORY_FILE), `${updated.map((row) => JSON.stringify(row)).join("\n")}\n`);
		}
		return purgedFields;
	});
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
	if (text !== null && parseMemory(text)?.edited === "user") return true;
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
	if (text === null) return false;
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
