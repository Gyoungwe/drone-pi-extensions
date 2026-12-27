/**
 * Layer 2 append-only JSONL archive (`.archive.jsonl`): zero silent data loss.
 * - Permissions enforced at `0o600` with symlink refusal (`lstatSync` / `O_NOFOLLOW`).
 * - Redacts credentials before persisting (never stores plaintext secrets).
 * - Supports atomic single-entry and group undo with concurrent-edit CONFLICT guard.
 */

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { contentHash, isEntryFile, type MemoryEntry, parseMemory, readMemoryText } from "./entries.js";
import { assertSafeMemoryDir, assertSafeMemoryFile, restoreMemoryText } from "./files.js";
import { containsCredential } from "./guard.js";
import { withMemoryDirLock } from "./lock.js";
import { isPurgedCredentialText, recordRevision } from "./revisions.js";

export const ARCHIVE_FILE = ".archive.jsonl";
export const ARCHIVE_REASONS = [
	"superseded",
	"consolidated",
	"expired",
	"user_forgot",
	"user_undo",
	"demoted_core",
] as const;
export type ArchiveReason = (typeof ARCHIVE_REASONS)[number];

export type MemoryArchiveErrorCode =
	| "NOT_FOUND"
	| "CONFLICT"
	| "CREDENTIAL_PURGED"
	| "INVALID_FILE"
	| "SYMLINK_REFUSED";

export class MemoryArchiveError extends Error {
	constructor(
		readonly code: MemoryArchiveErrorCode,
		message: string,
	) {
		super(message);
		this.name = "MemoryArchiveError";
	}
}

export interface MemoryArchiveEntry {
	readonly v: 1;
	readonly archiveId: string;
	readonly originalFile: string;
	readonly originalContent: string;
	readonly entrySnapshot: MemoryEntry | null;
	readonly replacedAt: string;
	readonly replacedBy?: string;
	readonly reason: ArchiveReason;
	readonly undoGroupId?: string;
	readonly contentSha256: string;
}

export interface AppendArchiveInput {
	readonly originalFile: string;
	readonly originalContent: string;
	readonly entrySnapshot?: MemoryEntry | null;
	readonly replacedAt?: string;
	readonly replacedBy?: string;
	readonly reason: ArchiveReason;
	readonly undoGroupId?: string;
}

export interface ListArchiveOptions {
	readonly reason?: ArchiveReason;
	readonly undoGroupId?: string;
	readonly file?: string;
	readonly limit?: number;
}

export interface RestoreArchiveResult {
	readonly restored: true;
	readonly archiveId: string;
	readonly file: string;
	readonly revisionId: number;
	readonly alreadyPresent?: boolean;
}

export interface RestoreArchiveGroupResult {
	readonly restored: true;
	readonly undoGroupId: string;
	readonly restoredFiles: readonly string[];
	readonly archiveIds: readonly string[];
	readonly revisionIds: readonly number[];
}

const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const APPEND_FLAGS = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | NOFOLLOW_FLAG;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW_FLAG;
const PURGED_PREFIX = "[purged: credential redacted sha256:";
const REASON_SET = new Set<string>(ARCHIVE_REASONS);

function redactText(text: string): { readonly text: string; readonly redacted: boolean } {
	if (!containsCredential(text)) return { text, redacted: false };
	return { text: `${PURGED_PREFIX}${contentHash(text).slice(0, 12)}]`, redacted: true };
}

function toCleanEntry(entry: MemoryEntry | null): MemoryEntry | null {
	if (!entry) return null;
	return {
		name: entry.name,
		description: entry.description,
		type: entry.type,
		body: entry.body,
		...(entry.author ? { author: entry.author } : {}),
		...(entry.edited ? { edited: entry.edited } : {}),
		...(entry.claim ? { claim: entry.claim } : {}),
		...(entry.sources?.length ? { sources: entry.sources } : {}),
		...(entry.host ? { host: entry.host } : {}),
		...(entry.origin ? { origin: entry.origin } : {}),
		...(entry.undoGroupId ? { undoGroupId: entry.undoGroupId } : {}),
		...(entry.supersedesId ? { supersedesId: entry.supersedesId } : {}),
		...(entry.locked === true ? { locked: true } : {}),
		...(entry.sentAt ? { sentAt: entry.sentAt } : {}),
		...(entry.eventOrDueDate ? { eventOrDueDate: entry.eventOrDueDate } : {}),
		...(entry.completedAt ? { completedAt: entry.completedAt } : {}),
		...(entry.savedAt ? { savedAt: entry.savedAt } : {}),
		...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
	};
}

function redactSnapshot(entry: MemoryEntry | null): MemoryEntry | null {
	const clean = toCleanEntry(entry);
	if (!clean) return null;
	const name = redactText(clean.name).text;
	const description = redactText(clean.description).text;
	const body = redactText(clean.body).text;
	const sources = clean.sources?.map((s) => ({
		...s,
		ref: redactText(s.ref).text,
		...(s.label ? { label: redactText(s.label).text } : {}),
	}));
	return { ...clean, name, description, body, ...(sources ? { sources } : {}) };
}

function isArchiveRow(value: unknown): value is MemoryArchiveEntry {
	const row = value as Partial<MemoryArchiveEntry> | null;
	return (
		row?.v === 1 &&
		typeof row.archiveId === "string" &&
		typeof row.originalFile === "string" &&
		typeof row.originalContent === "string" &&
		typeof row.replacedAt === "string" &&
		typeof row.reason === "string" &&
		REASON_SET.has(row.reason) &&
		typeof row.contentSha256 === "string"
	);
}

function assertArchivePathSafe(dir: string): string {
	assertSafeMemoryDir(dir);
	const path = assertSafeMemoryFile(dir, ARCHIVE_FILE);
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (st?.isSymbolicLink()) {
		throw new MemoryArchiveError("SYMLINK_REFUSED", `Refusing symlinked archive file: ${path}`);
	}
	return path;
}

function readAllArchiveRows(dir: string): MemoryArchiveEntry[] {
	const path = assertArchivePathSafe(dir);
	if (!existsSync(path)) return [];
	let fd: number;
	try {
		fd = openSync(path, READ_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return [];
		if (code === "ELOOP") {
			throw new MemoryArchiveError("SYMLINK_REFUSED", `Refusing symlinked archive file: ${path}`);
		}
		throw error;
	}
	try {
		const raw = readFileSync(fd, "utf8");
		const out: MemoryArchiveEntry[] = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as unknown;
				if (isArchiveRow(parsed)) out.push(parsed);
			} catch {
				// Ignore corrupt trailing line; valid historical lines stay readable.
			}
		}
		return out;
	} finally {
		closeSync(fd);
	}
}

/** Append one archive entry to `<dir>/.archive.jsonl` (`0o600`, symlink-safe, credential-redacted). */
export function appendArchiveEntry(dir: string, input: AppendArchiveInput): MemoryArchiveEntry {
	return withMemoryDirLock(dir, () => {
		mkdirSync(dir, { recursive: true });
		const path = assertArchivePathSafe(dir);
		const contentSha256 = contentHash(input.originalContent);
		const safeContent = redactText(input.originalContent);
		const parsedSnapshot = toCleanEntry(
			input.entrySnapshot !== undefined ? input.entrySnapshot : parseMemory(input.originalContent),
		);
		const entrySnapshot = safeContent.redacted ? redactSnapshot(parsedSnapshot) : parsedSnapshot;
		const row: MemoryArchiveEntry = {
			v: 1,
			archiveId: `arc_${randomUUID()}`,
			originalFile: input.originalFile,
			originalContent: safeContent.text,
			entrySnapshot,
			replacedAt: input.replacedAt ?? new Date().toISOString(),
			...(input.replacedBy ? { replacedBy: input.replacedBy } : {}),
			reason: input.reason,
			...(input.undoGroupId ? { undoGroupId: input.undoGroupId } : {}),
			contentSha256,
		};
		const fd = openSync(path, APPEND_FLAGS, 0o600);
		try {
			writeFileSync(fd, `${JSON.stringify(row)}\n`, "utf8");
		} finally {
			closeSync(fd);
		}
		chmodSync(path, 0o600);
		return row;
	});
}

/** List archive entries (newest last by default; supports reason, undoGroupId, file, and limit). */
export function listArchiveEntries(dir: string, options: ListArchiveOptions = {}): MemoryArchiveEntry[] {
	const rows = readAllArchiveRows(dir).filter((row) => {
		if (options.reason && row.reason !== options.reason) return false;
		if (options.undoGroupId && row.undoGroupId !== options.undoGroupId) return false;
		if (options.file && row.originalFile !== options.file) return false;
		return true;
	});
	if (typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0) {
		return rows.slice(-Math.floor(options.limit));
	}
	return rows;
}

function validateRestorable(dir: string, entry: MemoryArchiveEntry): "restore" | "already-present" {
	if (!isEntryFile(entry.originalFile)) {
		throw new MemoryArchiveError("INVALID_FILE", `Cannot restore non-entry file: ${entry.originalFile}`);
	}
	if (
		isPurgedCredentialText(entry.originalContent) ||
		contentHash(entry.originalContent) !== entry.contentSha256
	) {
		throw new MemoryArchiveError(
			"CREDENTIAL_PURGED",
			`Cannot restore ${entry.archiveId} (${entry.originalFile}): archived content was redacted or altered.`,
		);
	}
	const current = readMemoryText(dir, entry.originalFile);
	if (current !== undefined) {
		if (contentHash(current) === entry.contentSha256) return "already-present";
		throw new MemoryArchiveError(
			"CONFLICT",
			`Target file ${entry.originalFile} was concurrently recreated with different content; refusing to overwrite.`,
		);
	}
	return "restore";
}

/** Restore a single archived entry atomically with conflict guard. */
export function restoreArchiveEntry(dir: string, archiveId: string, actor = "user"): RestoreArchiveResult {
	return withMemoryDirLock(dir, () => {
		const entry = readAllArchiveRows(dir).find((row) => row.archiveId === archiveId);
		if (!entry) {
			throw new MemoryArchiveError("NOT_FOUND", `Archive entry not found: ${archiveId}`);
		}
		const state = validateRestorable(dir, entry);
		if (state === "already-present") {
			return { restored: true, archiveId, file: entry.originalFile, revisionId: 0, alreadyPresent: true };
		}
		restoreMemoryText(dir, entry.originalFile, entry.originalContent);
		const rev = recordRevision(dir, {
			actor,
			action: "undo",
			file: entry.originalFile,
			before: null,
			after: entry.originalContent,
		});
		return { restored: true, archiveId, file: entry.originalFile, revisionId: rev.id };
	});
}

/** Restore every archived entry belonging to `undoGroupId` atomically (pre-flight conflict check on all). */
export function restoreArchiveGroup(
	dir: string,
	undoGroupId: string,
	actor = "user",
): RestoreArchiveGroupResult {
	return withMemoryDirLock(dir, () => {
		const group = readAllArchiveRows(dir).filter((row) => row.undoGroupId === undoGroupId);
		if (group.length === 0) {
			throw new MemoryArchiveError("NOT_FOUND", `No archive entries found for undoGroupId: ${undoGroupId}`);
		}
		// Keep the earliest snapshot per originalFile within the group to restore pre-group state.
		const byFile = new Map<string, MemoryArchiveEntry>();
		for (const row of group) {
			if (!byFile.has(row.originalFile)) byFile.set(row.originalFile, row);
		}
		const targets = [...byFile.values()];
		const states = new Map<string, "restore" | "already-present">();
		for (const entry of targets) {
			states.set(entry.archiveId, validateRestorable(dir, entry));
		}
		const restoredFiles: string[] = [];
		const archiveIds: string[] = [];
		const revisionIds: number[] = [];
		for (const entry of targets) {
			archiveIds.push(entry.archiveId);
			if (states.get(entry.archiveId) === "already-present") {
				restoredFiles.push(entry.originalFile);
				continue;
			}
			restoreMemoryText(dir, entry.originalFile, entry.originalContent);
			const rev = recordRevision(dir, {
				actor,
				action: "undo",
				file: entry.originalFile,
				before: null,
				after: entry.originalContent,
			});
			restoredFiles.push(entry.originalFile);
			revisionIds.push(rev.id);
		}
		return { restored: true, undoGroupId, restoredFiles, archiveIds, revisionIds };
	});
}
