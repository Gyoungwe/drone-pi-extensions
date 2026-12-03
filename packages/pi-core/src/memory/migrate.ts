import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, parse } from "node:path";
import { contentHash, isEntryFile } from "./entries.js";
import { atomicWrite, rebuildMemoryIndex } from "./files.js";
import { MIGRATION_MARKER } from "./locations.js";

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
	return existsSync(dir) ? readdirSync(dir).filter(isEntryFile).sort() : [];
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
	mkdirSync(dir, { recursive: true });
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
	atomicWrite(
		join(dir, MIGRATION_MARKER),
		`${JSON.stringify({ v: 1, source: legacy, migratedAt: new Date().toISOString(), count: records.length, files: records }, null, 2)}\n`,
	);
	return "migrated";
}
