/**
 * Higher-level Layer 1 store operations: explicit lock toggling and atomic supersede-with-archive.
 */

import { appendArchiveEntry } from "./archive.js";
import { listMemoryDir, type MemoryEntry, serializeMemory } from "./entries.js";
import { restoreMemoryText } from "./files.js";
import { type MemoryLocation, memoryDirs } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import { recordRevision } from "./revisions.js";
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
	return withMemoryDirLock(dir, () => {
		const existing = listMemoryDir(dir).find((item) => item.file === file);
		if (!existing) throw new Error(`memory entry not found: ${file}`);
		const next: MemoryEntry = { ...existing, locked: locked ? true : undefined };
		const after = serializeMemory(next);
		restoreMemoryText(dir, file, after);
		const rev = recordRevision(dir, {
			actor: USER_AUTHOR,
			action: "save",
			file,
			before: existing.text,
			after,
		});
		return { file, locked, revisionId: rev.id, updatedAt: rev.at };
	});
}

/** Atomically archive an unlocked entry and replace it with a newer entry linked via `supersedesId`. */
export function supersedeMemoryEntry(
	location: MemoryLocation,
	actor: MemoryActor,
	targetFile: string,
	nextInput: Omit<SaveInput, "file" | "supersedesId">,
): { readonly file: string; readonly archiveId: string; readonly revisionId: number } {
	const store = openMemoryLayer(location);
	return withMemoryDirLock(store.dir, () => {
		const existing = listMemoryDir(store.dir).find((item) => item.file === targetFile);
		if (!existing) throw new Error(`memory entry not found: ${targetFile}`);
		if (actor !== USER_AUTHOR && existing.locked === true) {
			throw new Error(
				`${targetFile} is locked by the user; only its author or the user can change it. Write a new entry that refers to it instead.`,
			);
		}
		const archive = appendArchiveEntry(store.dir, {
			originalFile: targetFile,
			originalContent: existing.text,
			entrySnapshot: existing,
			reason: "superseded",
			replacedBy: targetFile,
			...(nextInput.undoGroupId ? { undoGroupId: nextInput.undoGroupId } : {}),
		});
		const saved = store.save(USER_AUTHOR, {
			...nextInput,
			file: targetFile,
			supersedesId: archive.archiveId,
		});
		return { file: saved.file, archiveId: archive.archiveId, revisionId: saved.revisionId };
	});
}
