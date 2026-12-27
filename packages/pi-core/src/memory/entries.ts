import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { splitFrontmatterBlock } from "@gyoungwe/node-runtime/frontmatter";
import { type MemoryChronology, parseChronologyFields, serializeChronologyLines } from "./chronology.js";

/**
 * Long-term memory files: one Markdown entry per file with a small frontmatter, plus a generated
 * `MEMORY.md` index. The format is the one Drone wrote, so copied entries stay byte-identical.
 */
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryClaim = "fact" | "judgment";
export const MEMORY_ORIGINS = ["auto_chat", "sleep_tidy", "user_manual", "tool_save", "ask_user"] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];
const ORIGIN_SET = new Set<string>(MEMORY_ORIGINS);
export const isMemoryOrigin = (value: unknown): value is MemoryOrigin =>
	typeof value === "string" && ORIGIN_SET.has(value);
export const MEMORY_SOURCE_KINDS = ["doi", "zotero", "wiki", "handoff", "artifact", "url", "note"] as const;
export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];
export interface MemorySource {
	kind: MemorySourceKind;
	ref: string;
	label?: string;
}
export const MEMORY_INDEX = "MEMORY.md";
export const CORE_PROFILE_FILE = "core-profile.md";
const MEMORY_INDEX_LOWER = MEMORY_INDEX.toLowerCase();
const CORE_PROFILE_FILE_LOWER = CORE_PROFILE_FILE.toLowerCase();
const MAX_MEMORY_SOURCES = 16;
const SOURCE_KIND_SET = new Set<string>(MEMORY_SOURCE_KINDS);
const hasControlChars = (s: string) => {
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
};

export interface MemoryEntry extends MemoryChronology {
	name: string;
	description: string;
	type: MemoryType;
	body: string;
	/** `bot:<id>`, `session:main`, or `user`; absent = an entry written without an identity (older). */
	author?: string;
	/** Set to `"user"` when created or edited by the user; survives `.history.jsonl` rollover. */
	edited?: "user";
	/** Absent on older entries; they are shown as unverified judgments, never as facts. */
	claim?: MemoryClaim;
	/** Structured provenance links; omitted when empty so older entries stay byte-identical. */
	sources?: MemorySource[];
	/** `reference` only: the compute host (pi-lab-tools SSH alias) the pointer applies to. */
	host?: string;
	/** Provenance of how this entry entered memory; omitted when absent. */
	origin?: MemoryOrigin;
	/** Shared group id for atomic batch undo (e.g. sleep consolidation or multi-item turn). */
	undoGroupId?: string;
	/** Points to the archiveId or file this entry superseded. */
	supersedesId?: string;
	/** Explicit user lock: when true, AI auto-modification and grooming are blocked (L3). */
	locked?: boolean;
}

/** SSH-alias shaped host label: no spaces, slashes, quotes, control chars or option-like leading `-`. */
const MEMORY_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isValidMemoryHost = (value: unknown): value is string =>
	typeof value === "string" && MEMORY_HOST_RE.test(value) && !value.includes("..");

/** Entries promoted into the SQLite observation store are archived and never injected or listed. */
export function isActiveEntry(entry: MemoryEntry): boolean {
	return !entry.sources?.some(
		(s) => s.kind === "note" && s.ref.startsWith("sqlite:") && s.label === "promoted",
	);
}

export function normalizeMemorySources(raw: unknown): MemorySource[] {
	if (!Array.isArray(raw)) return [];
	const out: MemorySource[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const candidate = item as { kind?: unknown; ref?: unknown; label?: unknown };
		if (typeof candidate.kind !== "string" || !SOURCE_KIND_SET.has(candidate.kind)) continue;
		if (typeof candidate.ref !== "string" || hasControlChars(candidate.ref)) continue;
		const ref = candidate.ref.trim();
		if (!ref) continue;
		if (
			candidate.label !== undefined &&
			(typeof candidate.label !== "string" || hasControlChars(candidate.label))
		)
			continue;
		const label = typeof candidate.label === "string" ? candidate.label.trim() : "";
		const key = `${candidate.kind}\0${ref}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ kind: candidate.kind as MemorySourceKind, ref, ...(label ? { label } : {}) });
		if (out.length >= MAX_MEMORY_SOURCES) break;
	}
	return out;
}

export type MemoryFile = MemoryEntry & { file: string; text: string };

export const isClaim = (value: unknown): value is MemoryClaim => value === "fact" || value === "judgment";
export const contentHash = (text: string) => sha256Hex(text);
function hasUnsafeFilenameChars(s: string): boolean {
	for (let i = 0; i < s.length; ) {
		const cp = s.codePointAt(i);
		if (cp === undefined) break;
		i += cp > 0xffff ? 2 : 1;
		if (
			cp <= 0x1f ||
			(cp >= 0x7f && cp <= 0x9f) ||
			cp === 0x061c ||
			(cp >= 0x200b && cp <= 0x200f) ||
			(cp >= 0x202a && cp <= 0x202e) ||
			cp === 0x2060 ||
			(cp >= 0x2066 && cp <= 0x2069) ||
			cp === 0xfeff ||
			(cp >= 0xe0000 && cp <= 0xe007f)
		) {
			return true;
		}
	}
	return false;
}

export const isEntryFile = (file: string): boolean => {
	const normalized = file.normalize("NFC");
	const lower = normalized.toLowerCase();
	return (
		!normalized.startsWith(".") &&
		!normalized.includes("..") &&
		!hasUnsafeFilenameChars(normalized) &&
		/^[^\\/]+\.md$/u.test(normalized) &&
		lower !== MEMORY_INDEX_LOWER &&
		lower !== CORE_PROFILE_FILE_LOWER
	);
};

export function memorySlug(name: string): string {
	const slug = name
		.normalize("NFC")
		.trim()
		.toLowerCase()
		.replaceAll(/[^\p{L}\p{N}]+/gu, "-")
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64);
	return slug || "memory";
}

const oneLine = (s: string) => s.replaceAll(/[\s\u0085]+/gu, " ").trim();
const YAML_RESERVED_LITERAL_RE = /^(?:true|false|yes|no|on|off|null|~|---|\.\.\.|[-?])$/iu;
const YAML_NEEDS_QUOTE_RE = /(?:^[-?]\s|[:#"'\\[\]{},&*!|>%@`])/u;
const YAML_META_NEEDS_QUOTE_RE = /(?:^[-?]\s|:(?:\s|$)|(?:^|\s)#|["'\\[\]{},&*!|>%@`])/u;
const yamlScalar = (s: string) => {
	const clean = oneLine(s);
	return YAML_NEEDS_QUOTE_RE.test(clean) || YAML_RESERVED_LITERAL_RE.test(clean)
		? JSON.stringify(clean)
		: clean;
};
const yamlMetaScalar = (s: string) => {
	const clean = oneLine(s);
	return YAML_META_NEEDS_QUOTE_RE.test(clean) || YAML_RESERVED_LITERAL_RE.test(clean)
		? JSON.stringify(clean)
		: clean;
};

function decodeYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed;
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return trimmed.slice(1, -1).replaceAll("''", "'");
	}
	return trimmed;
}

/** Author, claim and sources are written only when set, so an older entry rewritten stays byte-identical. */
export function serializeMemory(entry: MemoryEntry): string {
	const sources = normalizeMemorySources(entry.sources);
	const extra = [
		...(entry.author ? [`author: ${yamlMetaScalar(entry.author)}\n`] : []),
		...(entry.edited === "user" ? ["edited: user\n"] : []),
		...(entry.claim ? [`claim: ${entry.claim}\n`] : []),
		...(entry.type === "reference" && isValidMemoryHost(entry.host) ? [`host: ${entry.host}\n`] : []),
		...(isMemoryOrigin(entry.origin) ? [`origin: ${entry.origin}\n`] : []),
		...(entry.undoGroupId ? [`undoGroupId: ${yamlMetaScalar(entry.undoGroupId)}\n`] : []),
		...(entry.supersedesId ? [`supersedesId: ${yamlMetaScalar(entry.supersedesId)}\n`] : []),
		...(entry.locked === true ? ["locked: true\n"] : []),
		...(sources.length ? [`sources: ${JSON.stringify(sources)}\n`] : []),
		...serializeChronologyLines(entry),
	];
	return `---\nname: ${yamlScalar(entry.name)}\ndescription: ${yamlScalar(entry.description)}\ntype: ${entry.type}\n${extra.join("")}---\n\n${entry.body.trim()}\n`;
}

function parseSourcesField(raw: string | undefined): MemorySource[] {
	if (!raw) return [];
	try {
		return normalizeMemorySources(JSON.parse(raw));
	} catch {
		return [];
	}
}

export function parseMemory(text: string): MemoryEntry | null {
	const { hasFrontmatter, frontmatter, body } = splitFrontmatterBlock(text);
	if (!hasFrontmatter) return null;
	const fields: Record<string, string> = {};
	for (const line of frontmatter.split("\n")) {
		const i = line.indexOf(":");
		if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
	}
	const type = fields.type as MemoryType;
	const name = fields.name ? decodeYamlScalar(fields.name) : "";
	if (!name || !MEMORY_TYPES.includes(type)) return null;
	const sources = parseSourcesField(fields.sources);
	const chronology = parseChronologyFields(fields);
	return {
		name,
		description: fields.description ? decodeYamlScalar(fields.description) : "",
		type,
		body,
		...(fields.author ? { author: decodeYamlScalar(fields.author) } : {}),
		...(fields.edited === "user" ? { edited: "user" as const } : {}),
		...(isClaim(fields.claim) ? { claim: fields.claim } : {}),
		...(sources.length ? { sources } : {}),
		...(type === "reference" && isValidMemoryHost(fields.host) ? { host: fields.host } : {}),
		...(isMemoryOrigin(fields.origin) ? { origin: fields.origin } : {}),
		...(fields.undoGroupId ? { undoGroupId: decodeYamlScalar(fields.undoGroupId) } : {}),
		...(fields.supersedesId ? { supersedesId: decodeYamlScalar(fields.supersedesId) } : {}),
		...(fields.locked === "true" ? { locked: true } : {}),
		...chronology,
	};
}

export function indexLine(entry: MemoryEntry & { file: string }): string {
	const tags = [entry.author, entry.claim, entry.host ? `@${entry.host}` : undefined].filter(Boolean);
	return `- [${entry.name}](${entry.file}) — ${entry.type}: ${entry.description}${tags.length ? ` [${tags.join(", ")}]` : ""}`;
}

export function sortEntries<Entry extends MemoryEntry>(entries: readonly Entry[]): Entry[] {
	return entries
		.slice()
		.sort(
			(a, b) => MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type) || a.name.localeCompare(b.name),
		);
}

function safeEntryPath(dir: string, realDir: string, file: string): string | undefined {
	const target = join(dir, file);
	const st = lstatSync(target, { throwIfNoEntry: false });
	if (!st) return undefined;
	if (st.isSymbolicLink()) throw new Error(`Refusing symlinked memory file: ${target}`);
	if (!st.isFile()) return undefined;
	const realTarget = realpathSync(target);
	if (!realTarget.startsWith(`${realDir}${sep}`)) {
		throw new Error(`Memory file escapes memory directory: ${target}`);
	}
	return target;
}

function assertDirNotSymlink(dir: string): void {
	const resolved = resolve(dir);
	if (lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`Refusing symlinked memory directory: ${resolved}`);
	}
}

/** Resolve the actual on-disk filename matching `file` under NFC normalization (handles APFS/Linux NFD). */
export function findExistingEntryDiskName(dir: string, file: string): string | undefined {
	const normalized = file.normalize("NFC");
	if (!isEntryFile(normalized) || !existsSync(dir)) return undefined;
	if (lstatSync(join(dir, normalized), { throwIfNoEntry: false })) return normalized;
	if (file !== normalized && lstatSync(join(dir, file), { throwIfNoEntry: false })) return file;
	for (const raw of readdirSync(dir)) {
		if (raw.normalize("NFC") === normalized) return raw;
	}
	return undefined;
}

/** Every parseable entry of a directory with its raw text; a missing directory is empty. */
export function listMemoryDir(dir: string): MemoryFile[] {
	assertDirNotSymlink(dir);
	if (!existsSync(dir)) return [];
	const realDir = realpathSync(dir);
	const byNfc = new Map<string, string>();
	for (const rawFile of readdirSync(dir)) {
		const file = rawFile.normalize("NFC");
		if (!isEntryFile(file)) continue;
		if (!byNfc.has(file) || rawFile === file) byNfc.set(file, rawFile);
	}
	const out: MemoryFile[] = [];
	const entries = [...byNfc.entries()].sort((a, b) => a[0].localeCompare(b[0]));
	for (const [file, rawFile] of entries) {
		const target = safeEntryPath(dir, realDir, rawFile);
		if (!target) continue;
		const text = readFileSync(target, "utf8");
		const entry = parseMemory(text);
		if (entry) out.push({ ...entry, file, text });
	}
	return out;
}

export function readMemoryText(dir: string, file: string): string | undefined {
	assertDirNotSymlink(dir);
	const normalized = file.normalize("NFC");
	if (!isEntryFile(normalized) || !existsSync(dir)) return undefined;
	const realDir = realpathSync(dir);
	const diskName = findExistingEntryDiskName(dir, file);
	const target = diskName ? safeEntryPath(dir, realDir, diskName) : undefined;
	return target ? readFileSync(target, "utf8") : undefined;
}
