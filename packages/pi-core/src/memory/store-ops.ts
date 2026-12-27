/**
 * Higher-level Layer 1 store operations: explicit lock toggling and atomic supersede-with-archive.
 */

import { appendArchiveEntry } from "./archive.js";
import { mergeChronology } from "./chronology.js";
import {
	isValidMemoryHost,
	listMemoryDir,
	type MemoryEntry,
	normalizeMemorySources,
	serializeMemory,
} from "./entries.js";
import { restoreMemoryText } from "./files.js";
import { type MemoryLocation, memoryDirs } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import { externallyModified, readRevisions, recordRevision } from "./revisions.js";
import { type MemoryActor, openMemoryLayer, type SaveInput, USER_AUTHOR } from "./store.js";

/** Toggle explicit `locked` protection on a Layer 1 memory entry. */
export function toggleMemoryLock(
	dirOrLocation: string | MemoryLocation,
	file: string,
	locked: boolean,
): {
	readonly file: string;
	readonly locked: boolean;
	readonly revisionId: number;
	readonly updatedAt: string;
} {
	const dir = typeof dirOrLocation === "string" ? dirOrLocation : memoryDirs(dirOrLocation).dir;
	const normalized = file.normalize("NFC");
	return withMemoryDirLock(dir, () => {
		const existing = listMemoryDir(dir).find((item) => item.file === normalized);
		if (!existing) throw new Error(`memory entry not found: ${file}`);
		const next: MemoryEntry = { ...existing, locked: locked ? true : undefined };
		const after = serializeMemory(next);
		restoreMemoryText(dir, existing.file, after);
		const rev = recordRevision(dir, {
			actor: USER_AUTHOR,
			action: "save",
			file: existing.file,
			before: existing.text,
			after,
		});
		return { file: existing.file, locked, revisionId: rev.id, updatedAt: rev.at };
	});
}

function resolveSupersedeHost(input: Omit<SaveInput, "file" | "supersedesId">, existingHost?: string) {
	const raw = input.host === undefined ? existingHost : input.host.trim();
	if (!raw) return undefined;
	if (input.type !== "reference") {
		if (input.host === undefined) return undefined;
		throw new Error('`host` applies only to type "reference" memories');
	}
	if (!isValidMemoryHost(raw)) {
		throw new Error(`invalid host alias: ${JSON.stringify(String(raw).slice(0, 80))}`);
	}
	return raw;
}

/** Atomically archive an unlocked entry and replace it with a newer entry linked via `supersedesId`. */
export function supersedeMemoryEntry(
	location: MemoryLocation,
	actor: MemoryActor,
	targetFile: string,
	nextInput: Omit<SaveInput, "file" | "supersedesId">,
): { readonly file: string; readonly archiveId: string; readonly revisionId: number } {
	const store = openMemoryLayer(location);
	const normalizedTarget = targetFile.normalize("NFC");
	return withMemoryDirLock(store.dir, () => {
		const existing = listMemoryDir(store.dir).find((item) => item.file === normalizedTarget);
		if (!existing) throw new Error(`memory entry not found: ${targetFile}`);
		const canonicalFile = existing.file;
		if (actor !== USER_AUTHOR) {
			if (existing.locked === true) {
				throw new Error(
					`${canonicalFile} is locked by the user; only its author or the user can change it. Write a new entry that refers to it instead.`,
				);
			}
			const rows = readRevisions(store.dir);
			if (externallyModified(store.dir, canonicalFile, existing.text, rows)) {
				throw new Error(
					`${canonicalFile} was changed by hand outside pi-core; only its author or the user can change it. Write a new entry that refers to it instead.`,
				);
			}
		}
		const host = resolveSupersedeHost(nextInput, existing.host);
		const sources = normalizeMemorySources(nextInput.sources);
		const chronology = mergeChronology(existing, nextInput, {
			savedAt: nextInput.savedAt,
			evidenceText: nextInput.body,
			completionConfirmed: nextInput.completionConfirmed,
		});
		const archive = appendArchiveEntry(store.dir, {
			originalFile: canonicalFile,
			originalContent: existing.text,
			entrySnapshot: existing,
			reason: "superseded",
			replacedBy: canonicalFile,
			...(nextInput.undoGroupId ? { undoGroupId: nextInput.undoGroupId } : {}),
		});
		const edited = actor === USER_AUTHOR || existing.edited === "user" ? ("user" as const) : undefined;
		const author = existing.author ?? (actor === null ? undefined : actor);
		const locked = nextInput.locked !== undefined ? nextInput.locked : existing.locked;
		const entry: MemoryEntry = {
			type: nextInput.type,
			name: nextInput.name,
			description: nextInput.description?.trim() || nextInput.name,
			body: nextInput.body,
			...(author ? { author } : {}),
			...(edited ? { edited } : {}),
			claim: nextInput.claim ?? "judgment",
			...(sources.length ? { sources } : {}),
			...(host ? { host } : {}),
			...((nextInput.origin ?? existing.origin) ? { origin: nextInput.origin ?? existing.origin } : {}),
			...(nextInput.undoGroupId ? { undoGroupId: nextInput.undoGroupId } : {}),
			supersedesId: archive.archiveId,
			...(locked === true ? { locked: true } : {}),
			...chronology,
		};
		const after = serializeMemory(entry);
		restoreMemoryText(store.dir, canonicalFile, after);
		const revision = recordRevision(store.dir, {
			actor,
			action: "save",
			file: canonicalFile,
			before: existing.text,
			after,
		});
		return { file: canonicalFile, archiveId: archive.archiveId, revisionId: revision.id };
	});
}
