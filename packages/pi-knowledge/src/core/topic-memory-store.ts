import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readNoteFile } from "./files.js";
import type { TopicMemoryStorageFactory } from "./topic-memory.js";
import {
	normalizeTopic,
	safeInteger,
	TOPIC_MEMORY_LIMITS,
	TOPIC_MEMORY_VERSION,
	type TopicRecord,
	text,
} from "./topic-memory-schema.js";

export interface TopicDocument {
	version: typeof TOPIC_MEMORY_VERSION;
	vaultId: string;
	project: string;
	revision: number;
	updatedAt?: unknown;
	topics: TopicRecord[];
	/** Set by an updater that must leave the stored document untouched. */
	__topicNoop?: boolean;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code; // fs-style rejections

export function projectKey(project: unknown) {
	const value = text(project, 120);
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error("Invalid knowledge project");
	return value;
}
/** A local store needs the owner's directory; an unconfigured owner has none. */
export function requireDirectory(directory: string | null | undefined) {
	if (typeof directory !== "string") throw new Error("Invalid topic memory binding");
	return directory;
}
export function memoryPath(directory: string, vaultId: string, project: string) {
	if (!isAbsolute(directory) || !/^[a-f0-9]{24}$/.test(vaultId))
		throw new Error("Invalid topic memory binding");
	return join(resolve(directory), vaultId, "topic-memory", `${projectKey(project)}.json`);
}
export async function ensureWithin(root: string, target: string) {
	const lexicalRoot = resolve(root);
	const actualRoot = await realpath(root).catch(() => lexicalRoot);
	const lexicalParent = resolve(dirname(target));
	const rebased = lexicalParent.startsWith(lexicalRoot)
		? join(actualRoot, lexicalParent.slice(lexicalRoot.length))
		: lexicalParent;
	const parent = await realpath(rebased).catch(() => rebased);
	const rel = relative(actualRoot, parent);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
		throw new Error("Topic memory path escapes knowledge directory");
	let cursor = actualRoot;
	for (const part of relative(actualRoot, rebased).split(sep).filter(Boolean)) {
		cursor = join(cursor, part);
		try {
			if ((await lstat(cursor)).isSymbolicLink())
				throw new Error("Topic memory path cannot traverse symlinks");
		} catch (error) {
			if (errorCode(error) !== "ENOENT") throw error;
			break;
		}
	}
	try {
		const stat = await lstat(target);
		if (stat.isSymbolicLink()) throw new Error("Topic memory file cannot be a symlink");
		if (!stat.isFile()) throw new Error("Topic memory path is not a regular file");
		if (stat.size > TOPIC_MEMORY_LIMITS.maxFileBytes) throw new Error("Topic memory file exceeds size limit");
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	return target;
}
export function blank(vaultId: string, project: string): TopicDocument {
	const now = new Date().toISOString();
	return {
		version: TOPIC_MEMORY_VERSION,
		vaultId,
		project,
		revision: 0,
		updatedAt: now,
		topics: [],
	};
}
export function validateDocument(value: unknown, vaultId: string, project: string): TopicDocument {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Corrupt topic memory; refusing overwrite");
	// Untrusted stored JSON: the envelope is checked here and every topic is normalized below.
	const doc = value as Record<string, unknown>;
	if (doc.version !== TOPIC_MEMORY_VERSION)
		throw new Error("Unsupported topic memory schema version; refusing overwrite");
	if (
		doc.vaultId !== vaultId ||
		doc.project !== project ||
		!safeInteger(doc.revision) ||
		doc.revision < 0 ||
		!Array.isArray(doc.topics)
	)
		throw new Error("Corrupt topic memory; refusing overwrite");
	if (doc.topics.length > TOPIC_MEMORY_LIMITS.maxTopics)
		throw new Error("Topic memory exceeds its bounded record limit");
	// The overrides restate values just proven equal, so the spread result is unchanged.
	return {
		...doc,
		version: TOPIC_MEMORY_VERSION,
		vaultId,
		project,
		revision: doc.revision,
		topics: doc.topics.map((topic) => normalizeTopic(topic, vaultId, project)),
	};
}
/** Read-only local storage: writes need the full entry, which supplies a writer. */
export function localTopicMemoryStorage(
	directory: string | null,
	writeDocument: ((path: string, value: TopicDocument) => Promise<void>) | null,
): TopicMemoryStorageFactory {
	return (binding, project) => {
		const root = requireDirectory(directory);
		const path = memoryPath(root, binding.vaultId, project);
		return {
			key: path,
			async read() {
				await ensureWithin(root, path);
				let raw: string;
				try {
					raw = await readFile(path, "utf8");
				} catch (error) {
					if (errorCode(error) === "ENOENT") return null;
					throw error;
				}
				if (Buffer.byteLength(raw) > TOPIC_MEMORY_LIMITS.maxFileBytes)
					throw new Error("Topic memory file exceeds size limit");
				try {
					return JSON.parse(raw);
				} catch (error) {
					if (error instanceof SyntaxError) throw new Error("Corrupt topic memory; refusing overwrite");
					throw error;
				}
			},
			async write(value) {
				if (!writeDocument) throw new Error(READ_ONLY_WRITE);
				await ensureWithin(root, path);
				await writeDocument(path, value as TopicDocument);
			},
			readSource: (source) => readNoteFile(binding.vault, source),
		};
	};
}

/** The read-only entry's answer to a write it cannot perform. */
export const READ_ONLY_WRITE =
	"This pi-knowledge session loaded only its read-only entry; writing needs the full entry (dist/index.mjs).";
