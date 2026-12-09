import { type CategorizedNote, createCategoryCountCache } from "./category-count-cache.js";
import {
	defaultCategoryRegistry,
	KNOWLEDGE_CATEGORIES,
	type LoadedCategoryRegistry,
} from "./category-registry.js";

/** The rows the category views read out of the index. */
export interface CategoryRow {
	path: string;
	title: string;
	kind: string;
	body: string;
	signature: string;
}

/** Where the category views read their rows from. */
export type CategoryRowLoader = () => readonly CategoryRow[];

export function categoryRowLoader(query: () => readonly unknown[]): CategoryRowLoader {
	return () => query() as readonly CategoryRow[];
}

/** One note in a category group. */
export interface RecentCategoryEntry {
	path: string;
	title: string;
	kind: string;
	updatedAt: number;
}

export interface CategoryViewEntry {
	id: string;
	label: string;
	aliases: string[];
	folder?: string;
	builtIn: boolean;
	origin: "builtin" | "user" | "ai" | "discovered";
	count: number;
	pinned?: boolean;
}

export interface CategoriesSnapshotView {
	revision: number;
	registryRevision: number;
	categories: CategoryViewEntry[];
	discovered: CategoryViewEntry[];
	counts: Record<string, number>;
	warnings?: string[];
}

/**
 * The most recent notes of each category (10 built-in seeds + any custom/discovered category).
 */
export function groupRecentByCategory(
	notes: readonly CategorizedNote[],
	limit = 10,
): Record<string, RecentCategoryEntry[]> {
	const groups: Record<string, RecentCategoryEntry[]> = Object.fromEntries(
		KNOWLEDGE_CATEGORIES.map((category) => [category, [] as RecentCategoryEntry[]]),
	);
	for (const note of notes) {
		if (note.category === "other") continue;
		if (!groups[note.category]) groups[note.category] = [];
		groups[note.category]?.push({
			path: note.path,
			title: note.title,
			kind: note.kind,
			updatedAt: note.updatedAt,
		});
	}
	const max = Math.max(1, Math.min(24, Math.floor(limit || 10)));
	for (const key of Object.keys(groups))
		groups[key] = (groups[key] ?? [])
			.sort((left, right) => right.updatedAt - left.updatedAt || left.path.localeCompare(right.path))
			.slice(0, max);
	return groups;
}

/**
 * The category views, bound to one index and optional Vault category registry.
 */
export function createCategoryViews(readRevision: () => number, readRegistry?: () => LoadedCategoryRegistry) {
	const cache = createCategoryCountCache();
	const currentRegistry = (): LoadedCategoryRegistry =>
		readRegistry?.() ?? {
			registry: defaultCategoryRegistry(),
			revision: 0,
			warnings: [],
			signature: null,
		};

	function counts(load: CategoryRowLoader, project?: string | null) {
		return cache.categoryCounts(readRevision(), load, project, currentRegistry());
	}

	function notes(load: CategoryRowLoader, project?: string | null) {
		return cache.categorizedNotes(readRevision(), load, project, currentRegistry());
	}

	function recent(load: CategoryRowLoader, project: string | null | undefined, limit: number) {
		return groupRecentByCategory(notes(load, project), limit);
	}

	function categories(load: CategoryRowLoader, project?: string | null): CategoriesSnapshotView {
		const revision = readRevision();
		const loaded = currentRegistry();
		const snapshot = cache.scan(revision, load, project, loaded);
		const registeredIds = new Set(loaded.registry.categories.map((entry) => entry.id));
		const formal: CategoryViewEntry[] = loaded.registry.categories.map((entry) => ({
			id: entry.id,
			label: entry.label,
			aliases: [...entry.aliases],
			...(entry.folder ? { folder: entry.folder } : {}),
			builtIn: Boolean(entry.builtIn),
			origin: entry.builtIn ? "builtin" : entry.createdBy === "ai" ? "ai" : "user",
			count: snapshot.counts[entry.id] ?? 0,
			...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
		}));
		const discovered: CategoryViewEntry[] = Object.entries(snapshot.discoveredLabels)
			.filter(([id]) => !registeredIds.has(id) && (snapshot.counts[id] ?? 0) > 0)
			.map(([id, label]) => ({
				id,
				label,
				aliases: [],
				builtIn: false,
				origin: "discovered" as const,
				count: snapshot.counts[id] ?? 0,
			}))
			.sort((left, right) => right.count - left.count || left.id.localeCompare(right.id));
		return {
			revision,
			registryRevision: loaded.revision,
			categories: formal,
			discovered,
			counts: { ...snapshot.counts },
			...(loaded.warnings.length ? { warnings: [...loaded.warnings] } : {}),
		};
	}

	return { counts, notes, recent, categories };
}
