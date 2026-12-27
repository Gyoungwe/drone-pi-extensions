import { type ArchiveReason, appendArchiveEntry } from "./archive.js";
import { type MemoryChronology, mergeChronology } from "./chronology.js";
import {
	contentHash,
	isValidMemoryHost,
	listMemoryDir,
	type MemoryClaim,
	type MemoryEntry,
	type MemoryFile,
	type MemoryOrigin,
	type MemorySource,
	type MemorySourceKind,
	memorySlug,
	normalizeMemorySources,
	parseMemory,
	readMemoryText,
	serializeMemory,
} from "./entries.js";
import {
	assertSafeProjectMemoryPaths,
	chooseFile,
	ensureProjectMemoryGitignore,
	restoreMemoryText,
} from "./files.js";
import { type MemoryLayer, type MemoryLocation, memoryDirs } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import { migrateLegacyMemory } from "./migrate.js";
import {
	externallyModified,
	isPurgedCredentialText,
	isUserProtected,
	type MemoryRevision,
	readRevisions,
	recordRevision,
} from "./revisions.js";

/** The user may change every entry; anyone else only entries with the same author that nobody edited by hand. */
export const USER_AUTHOR = "user";
/** Explicit non-empty pseudo-author for main-session writes (replaces ambiguous `null`). */
export const MAIN_SESSION_AUTHOR = "session:main";
/** Non-user system actor for autonomous sleep-hygiene consolidation (enforces lock & hand-edit guards). */
export const SLEEP_HYGIENE_AUTHOR = "system:sleep-hygiene";
export type MemoryActor = string | null;

export function canModify(actor: MemoryActor, author: string | null, edited = false): boolean {
	if (actor === USER_AUTHOR) return true;
	if (edited || actor === null) return false;
	if (actor === SLEEP_HYGIENE_AUTHOR) return true;
	if (author === null) return actor === MAIN_SESSION_AUTHOR;
	return actor === author;
}

/** One entry as tools and the library return it (`v: 1` contract, README). */
export interface MemoryEntryView extends MemoryChronology {
	file: string;
	name: string;
	description: string;
	type: MemoryEntry["type"];
	body: string;
	author: string | null;
	claim: MemoryClaim | null;
	sources: MemorySource[];
	/** `reference` entries only: the compute host (SSH alias) the pointer applies to. */
	host: string | null;
	origin?: MemoryOrigin;
	undoGroupId?: string;
	supersedesId?: string;
	locked: boolean;
	externallyModified: boolean;
	/** Provenance (`edited: user` or user revision). Does not block AI/grooming unless `locked: true`. */
	editedByUser: boolean;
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
	archiveId?: string;
}

export interface ForgetOptions {
	readonly reason?: ArchiveReason;
	readonly replacedBy?: string;
	readonly undoGroupId?: string;
}

export interface SaveInput extends MemoryChronology {
	type: MemoryEntry["type"];
	name: string;
	description?: string;
	body: string;
	claim?: MemoryClaim;
	sources?: readonly MemorySource[];
	file?: string;
	host?: string;
	origin?: MemoryOrigin;
	undoGroupId?: string;
	supersedesId?: string;
	locked?: boolean;
	completionConfirmed?: boolean;
}

function notYours(file: string, author: string | null, edited: boolean, locked = false): Error {
	const owner = locked
		? "is locked by the user"
		: edited
			? "was changed by hand outside pi-core"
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
		host: entry.host ?? null,
		...(entry.sentAt ? { sentAt: entry.sentAt } : {}),
		...(entry.eventOrDueDate ? { eventOrDueDate: entry.eventOrDueDate } : {}),
		...(entry.completedAt ? { completedAt: entry.completedAt } : {}),
		...(entry.savedAt ? { savedAt: entry.savedAt } : {}),
		...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
		...(entry.origin ? { origin: entry.origin } : {}),
		...(entry.undoGroupId ? { undoGroupId: entry.undoGroupId } : {}),
		...(entry.supersedesId ? { supersedesId: entry.supersedesId } : {}),
		locked: entry.locked === true,
		externallyModified: externallyModified(dir, entry.file, entry.text, rows),
		editedByUser: isUserProtected(dir, entry.file, entry.text, rows),
		hash: contentHash(entry.text),
	};
}

function buildMemoryChange(
	layer: MemoryLocation["layer"],
	revision: MemoryRevision,
	actor: MemoryActor,
	extra: { renamed?: boolean; claim?: MemoryClaim | null; archiveId?: string } = {},
): MemoryChange {
	const after = revision.after ?? revision.before;
	const { claim, ...rest } = extra;
	return {
		v: 1,
		action: revision.action,
		layer,
		file: revision.file,
		actor,
		claim: claim !== undefined ? claim : (after && parseMemory(after)?.claim) || null,
		revisionId: revision.id,
		hash: revision.afterHash,
		...rest,
	};
}

/**
 * Operations on one layer directory; the 0.x directory is copied in before the first use.
 * `migrate: false` skips that copy: the read-only entry without an identity writes nothing.
 */
export function openMemoryLayer(location: MemoryLocation, { migrate = true } = {}) {
	const { dir, legacy } = memoryDirs(location);
	const assertProjectSafe = () => {
		if (location.layer === "project" && location.projectPath)
			assertSafeProjectMemoryPaths(location.projectPath);
	};
	const ensureGitignore = () => {
		if (location.layer === "project" && location.projectPath)
			ensureProjectMemoryGitignore(location.projectPath);
	};
	if (migrate) {
		assertProjectSafe();
		if (migrateLegacyMemory(legacy, dir) === "migrated") ensureGitignore();
	}
	const { layer } = location;
	const view = (entry: MemoryFile, rows = readRevisions(dir)): MemoryEntryView =>
		buildEntryView(dir, entry, rows);
	const change: Change = (revision, actor, extra) => buildMemoryChange(layer, revision, actor, extra);
	const guard = (actor: MemoryActor, existing: MemoryFile) => {
		const rows = readRevisions(dir);
		const editedOutside = externallyModified(dir, existing.file, existing.text, rows);
		const isLocked = existing.locked === true;
		if (!canModify(actor, existing.author ?? null, editedOutside || isLocked))
			throw notYours(existing.file, existing.author ?? null, editedOutside, isLocked);
	};
	return {
		layer,
		dir,
		list: (): MemoryEntryView[] => {
			const rows = readRevisions(dir);
			return listMemoryDir(dir).map((entry) => view(entry, rows));
		},
		read: (file: string): MemoryEntryView | null => {
			const normalized = file.normalize("NFC");
			const entry = listMemoryDir(dir).find((item) => item.file === normalized);
			return entry ? view(entry) : null;
		},
		findBySource: (query: MemorySourceQuery): MemoryEntryView[] => {
			const ref = query.ref.trim();
			if (!ref) return [];
			const rows = readRevisions(dir);
			return listMemoryDir(dir)
				.filter((e) => e.sources?.some((s) => s.ref === ref && (!query.kind || s.kind === query.kind)))
				.map((e) => view(e, rows));
		},
		save: (actor: MemoryActor, input: SaveInput): MemoryChange => {
			ensureGitignore();
			return withMemoryDirLock(dir, () => save(dir, actor, input, guard, change));
		},
		forget: (actor: MemoryActor, file: string, options?: ForgetOptions): MemoryChange | null => {
			assertProjectSafe();
			return withMemoryDirLock(dir, () => forget(dir, actor, file, guard, change, options));
		},
		undo: (actor: MemoryActor, revisionId: number): MemoryChange => {
			assertProjectSafe();
			return withMemoryDirLock(dir, () => undo(dir, actor, revisionId, change));
		},
		history: (file?: string): MemoryRevision[] => {
			const normalized = file?.normalize("NFC");
			return readRevisions(dir).filter((row) => !normalized || row.file.normalize("NFC") === normalized);
		},
	};
}

type Guard = (actor: MemoryActor, existing: MemoryFile) => void;
type Change = (
	revision: MemoryRevision,
	actor: MemoryActor,
	extra?: { renamed?: boolean; claim?: MemoryClaim | null; archiveId?: string },
) => MemoryChange;

function forget(
	dir: string,
	actor: MemoryActor,
	file: string,
	guard: Guard,
	change: Change,
	options: ForgetOptions = {},
): MemoryChange | null {
	const normalized = file.normalize("NFC");
	const existing = listMemoryDir(dir).find((item) => item.file === normalized);
	if (!existing) return null;
	guard(actor, existing);
	const archive = appendArchiveEntry(dir, {
		originalFile: existing.file,
		originalContent: existing.text,
		entrySnapshot: existing,
		reason: options.reason ?? (actor === USER_AUTHOR ? "user_forgot" : "superseded"),
		...(options.replacedBy ? { replacedBy: options.replacedBy } : {}),
		...(options.undoGroupId ? { undoGroupId: options.undoGroupId } : {}),
	});
	restoreMemoryText(dir, existing.file, null);
	const revision = recordRevision(
		dir,
		{ actor, action: "forget", file: existing.file, before: existing.text, after: null },
		{ purgeCredentials: true },
	);
	return change(revision, actor, { claim: existing.claim ?? null, archiveId: archive.archiveId });
}

function save(dir: string, actor: MemoryActor, input: SaveInput, guard: Guard, change: Change): MemoryChange {
	const targetFile = input.file?.normalize("NFC");
	const existing = targetFile ? listMemoryDir(dir).find((item) => item.file === targetFile) : undefined;
	if (input.file && !existing) throw new Error(`memory entry not found: ${input.file}`);
	if (existing) guard(actor, existing);
	const host = resolveHost(input, existing);
	const rows = readRevisions(dir);
	const base = `${input.type}_${memorySlug(input.name)}`;
	const file =
		existing?.file ??
		chooseFile(dir, base, (current) => {
			if (actor === USER_AUTHOR) return false;
			const blocked = current.locked === true || externallyModified(dir, current.file, current.text, rows);
			return canModify(actor, current.author ?? null, blocked);
		});
	const before = readMemoryText(dir, file) ?? null;
	const prior = existing ?? (before ? (parseMemory(before) ?? undefined) : undefined);
	const author = existing ? existing.author : actor === null ? undefined : actor;
	const edited = actor === USER_AUTHOR || existing?.edited === "user" ? ("user" as const) : undefined;
	const locked = input.locked !== undefined ? input.locked : prior?.locked;
	const sources = normalizeMemorySources(input.sources);
	const chronology = mergeChronology(prior, input, {
		savedAt: input.savedAt,
		evidenceText: input.body,
		completionConfirmed: input.completionConfirmed,
	});
	const entry: MemoryEntry = {
		type: input.type,
		name: input.name,
		description: input.description?.trim() || input.name,
		body: input.body,
		...(author ? { author } : {}),
		...(edited ? { edited } : {}),
		claim: input.claim ?? "judgment",
		...(sources.length ? { sources } : {}),
		...(host ? { host } : {}),
		...((input.origin ?? prior?.origin) ? { origin: input.origin ?? prior?.origin } : {}),
		...(input.undoGroupId ? { undoGroupId: input.undoGroupId } : {}),
		...(input.supersedesId ? { supersedesId: input.supersedesId } : {}),
		...(locked === true ? { locked: true } : {}),
		...chronology,
	};
	const after = serializeMemory(entry);
	const archiveId =
		before !== null && before !== after && !input.supersedesId
			? appendArchiveEntry(dir, {
					originalFile: file,
					originalContent: before,
					entrySnapshot: prior ?? null,
					reason: "superseded",
					replacedBy: file,
					...(input.undoGroupId ? { undoGroupId: input.undoGroupId } : {}),
				}).archiveId
			: undefined;
	restoreMemoryText(dir, file, after);
	const revision = recordRevision(dir, { actor, action: "save", file, before, after });
	return change(revision, actor, {
		renamed: !existing && file !== `${base}.md`,
		...(archiveId ? { archiveId } : {}),
	});
}

function resolveHost(input: SaveInput, existing: MemoryFile | undefined): string | undefined {
	const raw = input.host === undefined ? existing?.host : input.host.trim();
	if (!raw) return undefined;
	if (input.type !== "reference") {
		if (input.host === undefined) return undefined;
		throw new Error('`host` applies only to type "reference" memories');
	}
	if (!isValidMemoryHost(raw))
		throw new Error(`invalid host alias: ${JSON.stringify(String(raw).slice(0, 80))}`);
	return raw;
}

function undo(dir: string, actor: MemoryActor, revisionId: number, change: Change): MemoryChange {
	const rows = readRevisions(dir);
	const revision = rows.find((row) => row.id === revisionId);
	if (!revision) throw new Error(`memory revision not found: ${revisionId}`);
	const canUndoRevision =
		actor === USER_AUTHOR ||
		(actor !== null &&
			(revision.actor === actor || (actor === MAIN_SESSION_AUTHOR && revision.actor === null)));
	if (!canUndoRevision)
		throw new Error(
			`revision ${revisionId} was made by ${revision.actor ?? "no identity"}; only it or the user can undo it.`,
		);
	const current = readMemoryText(dir, revision.file) ?? null;
	const currentLocked = current !== null && parseMemory(current)?.locked === true;
	const editedOutside = externallyModified(dir, revision.file, current, rows);
	if (actor !== USER_AUTHOR && (currentLocked || editedOutside))
		throw notYours(revision.file, null, editedOutside, currentLocked);
	if (
		(current === null ? null : contentHash(current)) !== revision.afterHash ||
		rows.some((r) => r.file === revision.file && r.id > revision.id)
	)
		throw new Error(`${revision.file} changed after revision ${revisionId}; undo the later change first.`);
	if (
		revision.before !== null &&
		(isPurgedCredentialText(revision.before) || contentHash(revision.before) !== revision.beforeHash)
	)
		throw new Error(
			`cannot undo revision ${revisionId} of ${revision.file}: historical content was purged because it contained a credential.`,
		);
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

export { supersedeMemoryEntry, toggleMemoryLock } from "./store-ops.js";
