import type { TidyEdit, TidyNotice } from "./kb-tidy-catalog.js";
import { frontmatterEnd, insideAny, inTableRow, lineAt, protectedRanges, WIKI_LINK } from "./kb-tidy-text.js";

/** Every note path of the Vault, for resolving link targets. */
export interface VaultNotes {
	paths: Set<string>;
	/** Lower-cased path → paths. */
	byPath: Map<string, string[]>;
	/** Lower-cased file name (with `.md`) → paths. */
	byName: Map<string, string[]>;
}

const lower = (value: string) => value.toLowerCase();
const fileName = (path: string) => path.split("/").at(-1) ?? path;
const push = (map: Map<string, string[]>, key: string, value: string) =>
	map.set(key, [...(map.get(key) ?? []), value]);

export function vaultNotes(paths: Iterable<string>): VaultNotes {
	const notes: VaultNotes = { paths: new Set(), byPath: new Map(), byName: new Map() };
	for (const path of paths) {
		notes.paths.add(path);
		push(notes.byPath, lower(path), path);
		push(notes.byName, lower(fileName(path)), path);
	}
	return notes;
}

/** Normalizes `.` and `..` segments; `null` when the path leaves the Vault. */
export function joinPath(directory: string, relative: string): string | null {
	const parts = directory ? directory.split("/") : [];
	for (const segment of relative.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (parts.length === 0) return null;
			parts.pop();
		} else parts.push(segment);
	}
	return parts.join("/");
}

const directoryOf = (path: string) => path.split("/").slice(0, -1).join("/");

function decode(value: string, keepSlash: boolean): string | null {
	try {
		return decodeURIComponent(keepSlash ? value.replaceAll(/%2F/giu, "%252F") : value);
	} catch {
		return null;
	}
}

function exactOrUnique(notes: VaultNotes, path: string): string | null {
	if (notes.paths.has(path)) return path;
	const matches = notes.byPath.get(lower(path)) ?? [];
	return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** A relative Markdown link target (`a/b.md`, `My%20Page%20<id>.md`, `a%2Fb.md`) as a note path. */
export function resolveRelative(notes: VaultNotes, from: string, target: string): string | null {
	for (const keepSlash of [true, false]) {
		const decoded = decode(target, keepSlash);
		const path = decoded === null ? null : joinPath(directoryOf(from), decoded);
		const found = path ? exactOrUnique(notes, path.endsWith(".md") ? path : `${path}.md`) : null;
		if (found) return found;
	}
	return null;
}

const UNSAFE = /[|#[\]^]/u;

/**
 * The shortest `[[ ]]` target that the index resolves to exactly this note: the bare name when
 * the file name is unique outside the Vault root, else the full path. Root notes never resolve.
 */
export function wikiTarget(notes: VaultNotes, path: string): string | null {
	if (!path.includes("/")) return null;
	const name = fileName(path).replace(/\.md$/u, "");
	if (UNSAFE.test(path)) return null;
	const unique = (notes.byName.get(lower(fileName(path))) ?? []).length === 1;
	return unique && !["index", "context"].includes(lower(name)) ? name : path.replace(/\.md$/u, "");
}

function wikiLink(target: string, anchor: string, label: string | null, inTable = false): string {
	const sep = inTable ? "\\|" : "|";
	const shown = label === null || label === target || label === "" ? "" : `${sep}${label}`;
	return `[[${target}${anchor}${shown}]]`;
}

export interface LinkRewrite {
	edits: TidyEdit[];
	notices: TidyNotice[];
}

const manual = (path: string, reason: string, text: string, index: number, detail: string): TidyNotice => ({
	path,
	category: "links",
	reason,
	detail,
	line: lineAt(text, index),
});

function markdownEdits(
	path: string,
	text: string,
	notes: VaultNotes,
	out: LinkRewrite,
	guard: Array<[number, number]>,
) {
	for (const match of text.matchAll(/(?<![!\\])\[([^[\]\n]*)\]\((<[^>\n]+>|[^)\s]+)\)/gu)) {
		const start = match.index;
		const end = start + match[0].length;
		const raw = (match[2] ?? "").replaceAll(/^<|>$/gu, "");
		if (insideAny(guard, start, end) || /^[a-z][a-z0-9+.-]*:|^#|^\//iu.test(raw)) continue;
		const [target = "", anchor = ""] = raw.split(/#(.*)/su);
		if (!/\.md$/iu.test(target) && !/%[0-9a-f]{2}/iu.test(target)) continue;
		const resolved = resolveRelative(notes, path, target);
		const link = resolved ? wikiTarget(notes, resolved) : null;
		const label = match[1] ?? "";
		const heading = anchor ? `#${decode(anchor, false) ?? anchor}` : "";
		// A `|`, `[` or `]` in the heading would end the target or the token early.
		if (!link || UNSAFE.test(label) || /[[\]|\n]/u.test(heading)) {
			const reason = !resolved ? "link-unresolved" : "link-target-unsafe";
			out.notices.push(manual(path, reason, text, start, raw));
			continue;
		}
		out.edits.push({ start, end, text: wikiLink(link, heading, label, inTableRow(text, start)) });
	}
}

/** `[[../x]]` relative wikilinks and Logseq `[[a/b]]` namespace links that name an `a%2Fb.md` file. */
function wikiEdits(
	path: string,
	text: string,
	notes: VaultNotes,
	out: LinkRewrite,
	guard: Array<[number, number]>,
) {
	for (const match of text.matchAll(WIKI_LINK)) {
		const start = match.index;
		const end = start + match[0].length;
		const rawTarget = (match[2] ?? "").trim();
		const rawAnchor = match[3] ?? "";
		const target =
			match[4] && !rawAnchor && rawTarget.endsWith("\\") ? rawTarget.slice(0, -1).trim() : rawTarget;
		const anchor = match[4] && rawAnchor.endsWith("\\") ? rawAnchor.slice(0, -1) : rawAnchor;
		if (insideAny(guard, start, end) || match[1] === "!") continue;
		let resolved: string | null = null;
		if (/^\.\.?\//u.test(target)) resolved = resolveRelative(notes, path, `${target}.md`);
		else if (target.includes("/") && !exactOrUnique(notes, `${target}.md`)) {
			const named = notes.byName.get(lower(`${target.replaceAll("/", "%2F")}.md`)) ?? [];
			resolved = named.length === 1 ? (named[0] ?? null) : null;
			if (named.length === 0) continue;
		} else continue;
		const link = resolved ? wikiTarget(notes, resolved) : null;
		if (!link) {
			out.notices.push(
				manual(path, resolved ? "link-target-unsafe" : "link-unresolved", text, start, target),
			);
			continue;
		}
		const alias = match[4] ? match[4].slice(1) : /^\.\.?\//u.test(target) ? null : target;
		out.edits.push({ start, end, text: wikiLink(link, anchor, alias, inTableRow(text, start)) });
	}
}

/**
 * Rewrites only the link token itself: relative Markdown links (Notion `%20` and 32-digit-ID
 * targets included) become `[[target|label]]`, relative and Logseq-namespace wikilinks point
 * at the real note. A target that does not resolve to exactly one note is left for the user.
 */
export function linkRewrites(path: string, text: string, notes: VaultNotes): LinkRewrite {
	const guard = protectedRanges(text, frontmatterEnd(text));
	const out: LinkRewrite = { edits: [], notices: [] };
	markdownEdits(path, text, notes, out, guard);
	wikiEdits(path, text, notes, out, guard);
	return out;
}
