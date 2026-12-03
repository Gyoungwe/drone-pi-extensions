import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	indexLine,
	isEntryFile,
	listMemoryDir,
	MEMORY_INDEX,
	type MemoryFile,
	sortEntries,
} from "./entries.js";

/** Writes to a memory directory; kept apart so the read-only entry never bundles a write API. */
export function atomicWrite(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, path);
	if (readFileSync(path, "utf8") !== text) throw new Error(`memory write did not read back: ${path}`);
}

export function rebuildMemoryIndex(dir: string): void {
	const lines = sortEntries(listMemoryDir(dir)).map(indexLine);
	atomicWrite(join(dir, MEMORY_INDEX), `# Memory index\n\n${lines.join("\n")}\n`);
}

/** Put an entry's text back (`null` deletes it) and rebuild the index. */
export function restoreMemoryText(dir: string, file: string, text: string | null): void {
	if (!isEntryFile(file)) throw new Error(`invalid memory file name: ${file}`);
	mkdirSync(dir, { recursive: true });
	if (text === null) rmSync(join(dir, file), { force: true });
	else atomicWrite(join(dir, file), text);
	rebuildMemoryIndex(dir);
}

/** The first `<base>.md`, `<base>-2.md`, … that is free or that `canTake` allows to overwrite. */
export function chooseFile(dir: string, base: string, canTake: (existing: MemoryFile) => boolean): string {
	const existing = new Map(listMemoryDir(dir).map((item) => [item.file, item]));
	for (let n = 1; ; n++) {
		const file = n === 1 ? `${base}.md` : `${base}-${n}.md`;
		const current = existing.get(file);
		if (current ? canTake(current) : !existsSync(join(dir, file))) return file;
	}
}
