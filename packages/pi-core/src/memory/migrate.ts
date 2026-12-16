import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, parse } from "node:path";
import { contentHash, isEntryFile, parseMemory } from "./entries.js";
import { atomicWrite, rebuildMemoryIndex } from "./files.js";
import { MIGRATION_MARKER, memoryDirs } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";

export interface MigrationRecord {
	source: string;
	target: string;
	sha256: string;
}

function freeName(dir: string, file: string): string {
	const { name } = parse(file);
	for (let n = 1; ; n++) {
		const candidate = `${name}-migrated${n === 1 ? "" : `-${n}`}.md`;
		if (!existsSync(join(dir, candidate))) return candidate;
	}
}

function entryFiles(dir: string): string[] {
	return existsSync(dir)
		? readdirSync(dir)
				.filter(isEntryFile)
				.sort()
				.map((file) => {
					if (!lstatSync(join(dir, file)).isFile()) throw new Error(`Invalid memory entry: ${file}`);
					return file;
				})
		: [];
}

/**
 * Copy the 0.x memory directory into the new one, once. Nothing is overwritten (a name taken by
 * different content is copied as `<name>-migrated.md`), an entry already present with the same
 * content is not copied again (so an interrupted run resumes without duplicates), every source
 * entry must be found in the target by digest before the marker is written, and the legacy
 * directory is left in place.
 */
export function migrateLegacyMemory(legacy: string, dir: string): "done" | "migrated" | "none" {
	if (existsSync(join(dir, MIGRATION_MARKER))) return "done";
	const sources = entryFiles(legacy);
	if (!sources.length) return "none";
	return withMemoryDirLock(dir, () => {
		if (existsSync(join(dir, MIGRATION_MARKER))) return "done";
		const freshSources = entryFiles(legacy);
		if (!freshSources.length) return "none";
		mkdirSync(dir, { recursive: true });
		const records = copyEntries(legacy, dir, freshSources);
		atomicWrite(
			join(dir, MIGRATION_MARKER),
			`${JSON.stringify({ v: 1, source: legacy, migratedAt: new Date().toISOString(), count: records.length, files: records }, null, 2)}\n`,
		);
		return "migrated";
	});
}
function copyEntries(legacy: string, dir: string, sources: string[]) {
	const present = new Map(
		entryFiles(dir).map((file) => [contentHash(readFileSync(join(dir, file), "utf8")), file]),
	);
	const records: MigrationRecord[] = [];
	for (const source of sources) {
		const text = readFileSync(join(legacy, source), "utf8");
		const sha256 = contentHash(text);
		let target = present.get(sha256);
		if (!target) {
			target = existsSync(join(dir, source)) ? freeName(dir, source) : source;
			atomicWrite(join(dir, target), text);
			present.set(sha256, target);
		}
		records.push({ source, target, sha256 });
	}
	const copied = new Set(entryFiles(dir).map((file) => contentHash(readFileSync(join(dir, file), "utf8"))));
	if (records.length !== sources.length || records.some((record) => !copied.has(record.sha256)))
		throw new Error(`memory migration from ${legacy} did not verify; the marker was not written`);
	rebuildMemoryIndex(dir);
	return records;
}

function projectDirs(projectPath: string) {
	const paths = memoryDirs({ layer: "project", projectPath });
	for (const path of [
		join(projectPath, ".pi"),
		join(projectPath, ".pi", "pi-core"),
		paths.dir,
		paths.legacy,
	]) {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`Linked memory path: ${path}`);
	}
	return paths;
}

/** Preview never writes. A copy preserves authors, sources and content bytes. */
export function projectMemoryCount(projectPath: string) {
	const { legacy, dir } = projectDirs(projectPath);
	const paths = existsSync(join(dir, MIGRATION_MARKER)) ? [dir] : [legacy, dir];
	return paths.flatMap((path) =>
		entryFiles(path).filter((file) => parseMemory(readFileSync(join(path, file), "utf8"))),
	).length;
}
export function copyProjectMemories(source: string, target: string) {
	const from = projectDirs(source);
	const to = projectDirs(target);
	migrateLegacyMemory(from.legacy, from.dir);
	const files = entryFiles(from.dir).filter((file) =>
		parseMemory(readFileSync(join(from.dir, file), "utf8")),
	);
	if (!files.length) return 0;
	migrateLegacyMemory(to.legacy, to.dir);
	return withMemoryDirLock(to.dir, () => {
		mkdirSync(to.dir, { recursive: true });
		return copyEntries(from.dir, to.dir, files).length;
	});
}
