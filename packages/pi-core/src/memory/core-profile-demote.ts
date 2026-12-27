import { appendArchiveEntry } from "./archive.js";
import type { CoreProfileItem } from "./core-profile.js";
import { CORE_PROFILE_FILE, type MemoryEntry, memorySlug, serializeMemory } from "./entries.js";
import { assertSafeMemoryFile, atomicWrite, chooseFile, restoreMemoryText } from "./files.js";
import { assertSafeMemoryWrite } from "./guard.js";
import { recordRevision } from "./revisions.js";

export interface DemotedCoreItem {
	readonly item: CoreProfileItem;
	readonly file: string;
	readonly archiveId: string;
}

export interface DemoteCoreProfileOptions {
	readonly actor?: string;
	readonly undoGroupId?: string;
	readonly name?: string;
}

export interface StagedDemotion {
	readonly entry: MemoryEntry;
	readonly file: string;
	readonly serialized: string;
}

export function stageDemotedLayer1(
	dir: string,
	victim: CoreProfileItem,
	actor: string,
	undoGroupId?: string,
	customName?: string,
): StagedDemotion {
	const trimmedCustom = customName?.trim();
	if (trimmedCustom) assertSafeMemoryWrite({ name: trimmedCustom, body: "ok" });
	const entry: MemoryEntry = {
		type: "user",
		name: trimmedCustom || `Core profile (${victim.category})`,
		description: victim.text.slice(0, 120),
		body: victim.text,
		author: actor,
		claim: "judgment",
		origin: victim.origin,
		...(victim.locked ? { locked: true } : {}),
		...(undoGroupId ? { undoGroupId } : {}),
		savedAt: new Date().toISOString(),
	};
	const file = chooseFile(dir, `user_${memorySlug(`${victim.category}-${victim.id}`)}`, () => false);
	const serialized = serializeMemory(entry);
	try {
		restoreMemoryText(dir, file, serialized);
	} catch (error) {
		try {
			restoreMemoryText(dir, file, null);
		} catch {
			// Best-effort cleanup if index rebuild failed after writing the staged file.
		}
		throw error;
	}
	return { entry, file, serialized };
}

export function commitDemotion(
	dir: string,
	serializedCore: string,
	victim: CoreProfileItem,
	formattedLine: string,
	staged: StagedDemotion,
	actor: string,
	undoGroupId?: string,
): DemotedCoreItem {
	try {
		atomicWrite(assertSafeMemoryFile(dir, CORE_PROFILE_FILE), serializedCore);
	} catch (error) {
		try {
			restoreMemoryText(dir, staged.file, null);
		} catch {
			// Best-effort compensation; preserve the primary write failure.
		}
		throw error;
	}
	recordRevision(dir, { actor, action: "save", file: staged.file, before: null, after: staged.serialized });
	const archive = appendArchiveEntry(dir, {
		originalFile: CORE_PROFILE_FILE,
		originalContent: formattedLine,
		entrySnapshot: staged.entry,
		replacedBy: staged.file,
		reason: "demoted_core",
		...(undoGroupId ? { undoGroupId } : {}),
	});
	return { item: victim, file: staged.file, archiveId: archive.archiveId };
}
