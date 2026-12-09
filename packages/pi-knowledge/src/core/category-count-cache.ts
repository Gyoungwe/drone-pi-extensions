import type { LoadedCategoryRegistry, VaultCategoryRegistry } from "./category-registry.js";
import { canRead } from "./files.js";
import { createRevisionCache } from "./graph-cache.js";
import { classifyNoteCategory, KNOWLEDGE_CATEGORIES } from "./note-category.js";

export type KnowledgeCategoryCounts = Record<string, number>;

interface CountableNote {
	path: string;
	body: string;
	signature?: string;
	title?: string;
	kind?: string;
}

/**
 * One note's category, and when it was last touched.
 */
export interface CategorizedNote {
	path: string;
	title: string;
	kind: string;
	category: string;
	discovered?: boolean;
	rawLabel?: string;
	/** The note's modification time, in milliseconds. */
	updatedAt: number;
}

export interface CategoryScanSnapshot {
	counts: KnowledgeCategoryCounts;
	notes: CategorizedNote[];
	discoveredLabels: Record<string, string>;
}

function emptyCounts(registry?: VaultCategoryRegistry): KnowledgeCategoryCounts {
	const counts: KnowledgeCategoryCounts = { other: 0 };
	for (const category of KNOWLEDGE_CATEGORIES) counts[category] = 0;
	for (const entry of registry?.categories ?? []) {
		if (!(entry.id in counts)) counts[entry.id] = 0;
	}
	return counts;
}

function updatedAt(signature: string | undefined): number {
	return Number.parseFloat(String(signature ?? "").split(":", 1)[0]) || 0;
}

/**
 * Category counts and categorized notes cached per `(indexRevision, registryRevision, scope)`.
 */
export function createCategoryCountCache() {
	const snapshots = createRevisionCache<CategoryScanSnapshot>();
	const registryState = { lastKey: "" };

	function scan(
		revision: number,
		load: () => readonly CountableNote[],
		project: string | null | undefined,
		loadedRegistry?: LoadedCategoryRegistry,
	): CategoryScanSnapshot {
		const regKey = `${loadedRegistry?.revision ?? 0}:${loadedRegistry?.signature ?? ""}`;
		if (registryState.lastKey !== regKey) {
			registryState.lastKey = regKey;
			snapshots.clear();
		}
		const scope = project === undefined ? "*" : (project ?? "");
		const cacheKey = `${regKey}\u0000${scope}`;
		const cached = snapshots.get(revision, cacheKey);
		if (cached) return cached;

		const registry = loadedRegistry?.registry;
		const result = emptyCounts(registry);
		const categorized: CategorizedNote[] = [];
		const discoveredLabels: Record<string, string> = {};
		for (const note of load()) {
			if (project !== undefined && !canRead(note.path, project)) continue;
			const classified = classifyNoteCategory(note, registry);
			result[classified.id] = (result[classified.id] ?? 0) + 1;
			if (classified.discovered && !(classified.id in discoveredLabels))
				discoveredLabels[classified.id] = classified.rawLabel ?? classified.id;
			categorized.push({
				path: note.path,
				title: note.title ?? note.path,
				kind: note.kind ?? "note",
				category: classified.id,
				...(classified.discovered ? { discovered: true, rawLabel: classified.rawLabel } : {}),
				updatedAt: updatedAt(note.signature),
			});
		}
		const snapshot: CategoryScanSnapshot = { counts: result, notes: categorized, discoveredLabels };
		snapshots.set(revision, cacheKey, snapshot);
		return snapshot;
	}

	function categoryCounts(
		revision: number,
		load: () => readonly CountableNote[],
		project: string | null | undefined,
		loadedRegistry?: LoadedCategoryRegistry,
	): KnowledgeCategoryCounts {
		return { ...scan(revision, load, project, loadedRegistry).counts };
	}

	function categorizedNotes(
		revision: number,
		load: () => readonly CountableNote[],
		project: string | null | undefined,
		loadedRegistry?: LoadedCategoryRegistry,
	): CategorizedNote[] {
		return scan(revision, load, project, loadedRegistry).notes;
	}

	return { scan, categoryCounts, categorizedNotes };
}
