import {
	contentHash,
	listMemoryDir,
	type MemoryClaim,
	type MemoryEntry,
	type MemoryFile,
	type MemorySource,
	type MemorySourceKind,
	memorySlug,
	normalizeMemorySources,
	parseMemory,
	readMemoryText,
	serializeMemory,
} from "./entries.js";
import { chooseFile, restoreMemoryText } from "./files.js";
import { type MemoryLayer, type MemoryLocation, memoryDirs } from "./locations.js";
import { migrateLegacyMemory } from "./migrate.js";
import {
	externallyModified,
	isUserProtected,
	type MemoryRevision,
	readRevisions,
	recordRevision,
} from "./revisions.js";

/** The user may change every entry; anyone else only entries with the same author that nobody edited by hand. */
export const USER_AUTHOR = "user";
export type MemoryActor = string | null;

export function canModify(actor: MemoryActor, author: string | null, edited = false): boolean {
	if (actor === USER_AUTHOR) return true;
	return !edited && actor === author;
}

/** One entry as tools and the library return it (`v: 1` contract, README). */
export interface MemoryEntryView {
	file: string;
	name: string;
	description: string;
	type: MemoryEntry["type"];
	body: string;
	author: string | null;
	claim: MemoryClaim | null;
	sources: MemorySource[];
	externallyModified: boolean;
	hash: string;
}

export interface MemorySourceQuery {
	kind?: MemorySourceKind;
	ref: string;
}

/** The receipt of a change; also the payload of `pi-core:memory.changed` (without the body). */
export interface MemoryChange {
	v: 1;
	action: MemoryRevision["action"];
	layer: MemoryLayer;
	file: string;
	actor: MemoryActor;
	claim: MemoryClaim | null;
	revisionId: number;
	hash: string | null;
	renamed?: boolean;
}

export interface SaveInput {
	type: MemoryEntry["type"];
	name: string;
	description?: string;
	body: string;
	claim?: MemoryClaim;
	sources?: readonly MemorySource[];
	/** Update this exact file (the library's "edit"); without it the entry gets its own name. */
	file?: string;
}

function notYours(file: string, author: string | null, edited: boolean, userProtected = false): Error {
	const owner = edited
		? "was changed by hand outside pi-core"
		: userProtected
			? "was edited by the user or has an unverified history"
			: `belongs to ${author ?? "an entry without author"}`;
	return new Error(
		`${file} ${owner}; only its author or the user can change it. Write a new entry that refers to it instead.`,
	);
}

function buildEntryView(dir: string, entry: MemoryFile, rows = readRevisions(dir)): MemoryEntryView {
	return {
		file: entry.file,
		name: entry.name,
		description: entry.description,
		type: entry.type,
		body: entry.body,
		author: entry.author ?? null,
		claim: entry.claim ?? null,
		sources: entry.sources ?? [],
		externallyModified: externallyModified(dir, entry.file, entry.text, rows),
		hash: contentHash(entry.text),
	};
}

function buildMemoryChange(
	layer: MemoryLocation["layer"],
	revision: MemoryRevision,
	actor: MemoryActor,
	extra: { renamed?: boolean } = {},
): MemoryChange {
	const after = revision.after ?? revision.before;
	return {
		v: 1,
		action: revision.action,
		layer,
		file: revision.file,
		actor,
		claim: (after && parseMemory(after)?.claim) || null,
		revisionId: revision.id,
		hash: revision.afterHash,
		...extra,
	};
}

/**
 * Operations on one layer directory; the 0.x directory is copied in before the first use.
 * `migrate: false` skips that copy: the read-only entry without an identity writes nothing.
 */
export function openMemoryLayer(location: MemoryLocation, { migrate = true } = {}) {
	const { dir, legacy } = memoryDirs(location);
	if (migrate) migrateLegacyMemory(legacy, dir);
	const { layer } = location;
	const view = (entry: MemoryFile, rows = readRevisions(dir)): MemoryEntryView =>
		buildEntryView(dir, entry, rows);
	const change: Change = (revision, actor, extra) => buildMemoryChange(layer, revision, actor, extra);
	const guard = (actor: MemoryActor, existing: MemoryFile) => {
		const rows = readRevisions(dir);
		const edited = externallyModified(dir, existing.file, existing.text, rows);
		const protectedByUser = isUserProtected(dir, existing.file, existing.text, rows);
		if (!canModify(actor, existing.author ?? null, edited || protectedByUser))
			throw notYours(existing.file, existing.author ?? null, edited, protectedByUser);
	};
	return {
		layer,
		dir,
		list: (): MemoryEntryView[] => {
			const rows = readRevisions(dir);
			return listMemoryDir(dir).map((entry) => view(entry, rows));
		},
		read: (file: string): MemoryEntryView | null => {
			const entry = listMemoryDir(dir).find((item) => item.file === file);
			return entry ? view(entry) : null;
		},
		findBySource: (query: MemorySourceQuery): MemoryEntryView[] => {
			const ref = query.ref.trim();
			if (!ref) return [];
			const rows = readRevisions(dir);
			return listMemoryDir(dir)
				.filter((entry) =>
					entry.sources?.some((source) => source.ref === ref && (!query.kind || source.kind === query.kind)),
				)
				.map((entry) => view(entry, rows));
		},
		save: (actor: MemoryActor, input: SaveInput): MemoryChange => save(dir, actor, input, guard, change),
		forget: (actor: MemoryActor, file: string): MemoryChange | null => {
			const existing = listMemoryDir(dir).find((item) => item.file === file);
			if (!existing) return null;
			guard(actor, existing);
			restoreMemoryText(dir, file, null);
			return change(
				recordRevision(dir, { actor, action: "forget", file, before: existing.text, after: null }),
				actor,
			);
		},
		undo: (actor: MemoryActor, revisionId: number): MemoryChange => undo(dir, actor, revisionId, change),
		history: (file?: string): MemoryRevision[] =>
			readRevisions(dir).filter((row) => !file || row.file === file),
	};
}

type Guard = (actor: MemoryActor, existing: MemoryFile) => void;
type Change = (revision: MemoryRevision, actor: MemoryActor, extra?: { renamed?: boolean }) => MemoryChange;

function save(dir: string, actor: MemoryActor, input: SaveInput, guard: Guard, change: Change): MemoryChange {
	const existing = input.file ? listMemoryDir(dir).find((item) => item.file === input.file) : undefined;
	if (input.file && !existing) throw new Error(`memory entry not found: ${input.file}`);
	if (existing) guard(actor, existing);
	const rows = readRevisions(dir);
	const base = `${input.type}_${memorySlug(input.name)}`;
	// A same-named entry is updated only when this actor may change it; otherwise the new one gets its own name.
	const file =
		existing?.file ??
		chooseFile(dir, base, (current) => {
			if (actor === USER_AUTHOR) return false;
			return canModify(actor, current.author ?? null, isUserProtected(dir, current.file, current.text, rows));
		});
	const before = readMemoryText(dir, file) ?? null;
	const author = existing ? existing.author : actor === null ? undefined : actor;
	const sources = normalizeMemorySources(input.sources);
	const entry: MemoryEntry = {
		type: input.type,
		name: input.name,
		description: input.description?.trim() || input.name,
		body: input.body,
		...(author ? { author } : {}),
		claim: input.claim ?? "judgment",
		...(sources.length ? { sources } : {}),
	};
	const after = serializeMemory(entry);
	restoreMemoryText(dir, file, after);
	const revision = recordRevision(dir, { actor, action: "save", file, before, after });
	return change(revision, actor, { renamed: !existing && file !== `${base}.md` });
}

function undo(dir: string, actor: MemoryActor, revisionId: number, change: Change): MemoryChange {
	const rows = readRevisions(dir);
	const revision = rows.find((row) => row.id === revisionId);
	if (!revision) throw new Error(`memory revision not found: ${revisionId}`);
	if (actor !== USER_AUTHOR && revision.actor !== actor)
		throw new Error(
			`revision ${revisionId} was made by ${revision.actor ?? "no identity"}; only it or the user can undo it.`,
		);
	const current = readMemoryText(dir, revision.file) ?? null;
	if (actor !== USER_AUTHOR && isUserProtected(dir, revision.file, current, rows))
		throw notYours(revision.file, null, externallyModified(dir, revision.file, current, rows), true);
	if ((current === null ? null : contentHash(current)) !== revision.afterHash)
		throw new Error(`${revision.file} changed after revision ${revisionId}; undo the later change first.`);
	restoreMemoryText(dir, revision.file, revision.before);
	return change(
		recordRevision(dir, {
			actor,
			action: "undo",
			file: revision.file,
			before: current,
			after: revision.before,
			undoOf: revision.id,
		}),
		actor,
	);
}
