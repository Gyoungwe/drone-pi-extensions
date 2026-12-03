import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Long-term memory files: one Markdown entry per file with a small frontmatter, plus a generated
 * `MEMORY.md` index. The format is the one Drone wrote, so copied entries stay byte-identical.
 */
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryClaim = "fact" | "judgment";
export const MEMORY_INDEX = "MEMORY.md";

export interface MemoryEntry {
	name: string;
	description: string;
	type: MemoryType;
	body: string;
	/** `bot:<id>` or `user`; absent = an entry written without an identity (plain Pi or older). */
	author?: string;
	/** Absent on older entries; they are shown as unverified judgments, never as facts. */
	claim?: MemoryClaim;
}

export type MemoryFile = MemoryEntry & { file: string; text: string };

export const isClaim = (value: unknown): value is MemoryClaim => value === "fact" || value === "judgment";
export const contentHash = (text: string) => createHash("sha256").update(text).digest("hex");
export const isEntryFile = (file: string) => /^[^\\/]+\.md$/.test(file) && file !== MEMORY_INDEX;

export function memorySlug(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return slug || "memory";
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Author and claim are written only when set, so an older entry rewritten stays byte-identical. */
export function serializeMemory(entry: MemoryEntry): string {
	const extra = [
		...(entry.author ? [`author: ${oneLine(entry.author)}\n`] : []),
		...(entry.claim ? [`claim: ${entry.claim}\n`] : []),
	];
	return `---\nname: ${oneLine(entry.name)}\ndescription: ${oneLine(entry.description)}\ntype: ${entry.type}\n${extra.join("")}---\n\n${entry.body.trim()}\n`;
}

export function parseMemory(text: string): MemoryEntry | null {
	const m = text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	if (!m) return null;
	const fields: Record<string, string> = {};
	for (const line of (m[1] ?? "").split("\n")) {
		const i = line.indexOf(":");
		if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
	}
	const type = fields.type as MemoryType;
	if (!fields.name || !MEMORY_TYPES.includes(type)) return null;
	return {
		name: fields.name,
		description: fields.description ?? "",
		type,
		body: (m[2] ?? "").trim(),
		...(fields.author ? { author: fields.author } : {}),
		...(isClaim(fields.claim) ? { claim: fields.claim } : {}),
	};
}

export function indexLine(entry: MemoryEntry & { file: string }): string {
	const tags = [entry.author, entry.claim].filter(Boolean);
	return `- [${entry.name}](${entry.file}) — ${entry.type}: ${entry.description}${tags.length ? ` [${tags.join(", ")}]` : ""}`;
}

export function sortEntries<Entry extends MemoryEntry>(entries: readonly Entry[]): Entry[] {
	return entries
		.slice()
		.sort(
			(a, b) => MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type) || a.name.localeCompare(b.name),
		);
}

/** Every parseable entry of a directory with its raw text; a missing directory is empty. */
export function listMemoryDir(dir: string): MemoryFile[] {
	if (!existsSync(dir)) return [];
	const out: MemoryFile[] = [];
	for (const file of readdirSync(dir).filter(isEntryFile).sort()) {
		const text = readFileSync(join(dir, file), "utf8");
		const entry = parseMemory(text);
		if (entry) out.push({ ...entry, file, text });
	}
	return out;
}

export function readMemoryText(dir: string, file: string): string | undefined {
	if (!isEntryFile(file) || !existsSync(join(dir, file))) return undefined;
	return readFileSync(join(dir, file), "utf8");
}
