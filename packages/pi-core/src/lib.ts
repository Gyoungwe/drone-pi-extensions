/**
 * Library export (`"."`) for hosts such as Drone's "Knowledge & Memory" page. It reads and writes
 * the same files as `memory_save`, needs no Pi session and registers nothing; every change here is
 * made as the user, who may change every entry. Contract: README "Contract with Drone".
 */
import type { MemoryClaim, MemoryType } from "./memory/entries.js";
import type { MemoryLocation } from "./memory/locations.js";
import type { MemoryRevision } from "./memory/revisions.js";
import { type MemoryChange, type MemoryEntryView, openMemoryLayer, USER_AUTHOR } from "./memory/store.js";

export type { MemoryAccess, MemoryIdentity } from "./memory/context.js";
export { MEMORY_CHANGED_TOPIC, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC } from "./memory/context.js";
export type { MemoryClaim, MemoryType } from "./memory/entries.js";
export { MEMORY_TYPES } from "./memory/entries.js";
export type { MemoryLayer, MemoryLocation } from "./memory/locations.js";
export type { MemoryRevision } from "./memory/revisions.js";
export type { MemoryChange, MemoryEntryView } from "./memory/store.js";
export { TASK_STATUS_MESSAGE } from "./task-runtime/task-types.js";
export type { TodoItem, TodoStatus, WorkbenchMemory, WorkbenchSnapshot } from "./workbench.js";
export { WORKBENCH_ENTRY } from "./workbench.js";

export const MEMORY_LIBRARY_VERSION = 1 as const;

export interface MemoryList {
	v: 1;
	layer: MemoryLocation["layer"];
	dir: string;
	entries: MemoryEntryView[];
}

export interface MemoryHistory {
	v: 1;
	layer: MemoryLocation["layer"];
	revisions: MemoryRevision[];
}

export interface UserMemoryInput {
	type: MemoryType;
	name: string;
	description?: string;
	body: string;
	claim?: MemoryClaim;
	/** Edit this entry; without it a new entry is created and never replaces another one. */
	file?: string;
}

export function listMemories(location: MemoryLocation): MemoryList {
	const layer = openMemoryLayer(location);
	return { v: 1, layer: location.layer, dir: layer.dir, entries: layer.list() };
}

export function readMemory(
	location: MemoryLocation,
	file: string,
): { v: 1; layer: MemoryLocation["layer"]; entry: MemoryEntryView | null } {
	return { v: 1, layer: location.layer, entry: openMemoryLayer(location).read(file) };
}

export function saveMemoryAsUser(location: MemoryLocation, input: UserMemoryInput): MemoryChange {
	const name = input.name.trim();
	const body = input.body.trim();
	if (!name || !body) throw new Error("name and body are required");
	return openMemoryLayer(location).save(USER_AUTHOR, { ...input, name, body });
}

/** null when there is no such entry. */
export function forgetMemoryAsUser(location: MemoryLocation, file: string): MemoryChange | null {
	return openMemoryLayer(location).forget(USER_AUTHOR, file);
}

export function undoMemoryRevision(location: MemoryLocation, revisionId: number): MemoryChange {
	return openMemoryLayer(location).undo(USER_AUTHOR, revisionId);
}

/** Newest last; pass `file` for one entry's history. */
export function memoryHistory(location: MemoryLocation, file?: string): MemoryHistory {
	return { v: 1, layer: location.layer, revisions: openMemoryLayer(location).history(file) };
}
