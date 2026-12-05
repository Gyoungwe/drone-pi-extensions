import {
	relocate,
	type TidyEdit,
	type TidyMove,
	type TidyNotice,
	type TidyRelink,
} from "./kb-tidy-catalog.js";
import { joinPath, type VaultNotes, vaultNotes, wikiTarget } from "./kb-tidy-links.js";
import {
	applyEdits,
	frontmatterEnd,
	insideAny,
	inTableRow,
	protectedRanges,
	WIKI_LINK,
} from "./kb-tidy-text.js";
import { onlyLinkSpans } from "./kb-tidy-verify.js";

export interface RelinkEdit extends TidyEdit {
	moves: number[];
}
export interface NoteRelinks {
	edits: RelinkEdit[];
	/** Moves a link of this note needs but no edit can follow; running them would break the link. */
	blocked: number[];
}

const lower = (value: string) => value.toLowerCase();
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
const nameOf = (path: string) => path.split("/").at(-1) ?? path;
const MARKDOWN_LINK = /(?<!\\)(!?)\[([^[\]\n]*)\]\((<[^>\n]+>|[^)\s<>]+)\)/gu;
const HTML_URL = /\b(src|href)[ \t]*=[ \t]*(["'])([^"'<>\n]*)\2/giu;

/**
 * `[[target]]` as Obsidian resolves it: a full path or a unique name, the file or its `.md` note.
 * Root notes count too: the index ignores them, but a move must not break a link Obsidian follows.
 */
function resolveWiki(files: VaultNotes, target: string): string | null {
	const candidates = /\.[A-Za-z0-9]+$/u.test(nameOf(target)) ? [target, `${target}.md`] : [`${target}.md`];
	for (const path of candidates) {
		if (target.includes("/")) {
			if (files.paths.has(path)) return path;
			continue;
		}
		const named = files.byName.get(lower(path)) ?? [];
		if (named.length === 1 && named[0]) return named[0];
	}
	return null;
}

function existing(files: VaultNotes, path: string): string | null {
	if (files.paths.has(path)) return path;
	const matches = files.byPath.get(lower(path)) ?? [];
	return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** A Markdown or HTML URL as a Vault file: relative to the note, else from the Vault root. */
function resolveUrl(files: VaultNotes, from: string, url: string): { path: string; rooted: boolean } | null {
	for (const rooted of url.startsWith("/") ? [true] : [false, true])
		for (const raw of [url.replaceAll(/%2F/giu, "%252F"), url]) {
			let decoded: string;
			try {
				decoded = decodeURIComponent(raw);
			} catch {
				continue;
			}
			const joined = joinPath(rooted ? "" : parentOf(from), decoded);
			const path = joined ? existing(files, joined) : null;
			if (path) return { path, rooted };
		}
	return null;
}

const encodeSegment = (segment: string) =>
	encodeURIComponent(segment).replaceAll(
		/[()]/gu,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);

/** The URL from `from` to `to` in the style the note used: relative or Vault-rooted, encoded or `<raw>`. */
function urlFor(from: string, to: string, style: { rooted: boolean; slash: boolean; raw: boolean }): string {
	const source = style.rooted ? [] : parentOf(from).split("/").filter(Boolean);
	const target = to.split("/");
	let common = 0;
	while (common < source.length && common < target.length - 1 && source[common] === target[common]) common++;
	const parts = [...source.slice(common).map(() => ".."), ...target.slice(common)];
	return (style.slash ? "/" : "") + (style.raw ? parts.join("/") : parts.map(encodeSegment).join("/"));
}

/** Moves whose new file name now shares a bare link name with an unmoved note. */
function collisions(moves: readonly TidyMove[], path: string): number[] {
	return moves.flatMap((move, index) => (lower(nameOf(move.to)) === lower(nameOf(path)) ? [index] : []));
}

interface Scan {
	before: VaultNotes;
	after: VaultNotes;
	moves: readonly TidyMove[];
	path: string;
	source: { path: string; moves: number[] };
	text: string;
	used: Array<[number, number]>;
	out: NoteRelinks;
}

function add(scan: Scan, start: number, end: number, text: string, moves: number[]) {
	scan.out.edits.push({ start, end, text, moves });
	scan.used.push([start, end]);
}

function wikiRelinks(scan: Scan) {
	for (const match of scan.text.matchAll(WIKI_LINK)) {
		const start = match.index;
		const end = start + match[0].length;
		const rawTarget = (match[2] ?? "").trim();
		const rawAnchor = match[3] ?? "";
		const target =
			match[4] && !rawAnchor && rawTarget.endsWith("\\") ? rawTarget.slice(0, -1).trim() : rawTarget;
		const anchor = match[4] && rawAnchor.endsWith("\\") ? rawAnchor.slice(0, -1) : rawAnchor;
		const old = insideAny(scan.used, start, end) ? null : resolveWiki(scan.before, target);
		if (!old) continue;
		const moved = relocate(old, scan.moves);
		if (resolveWiki(scan.after, target) === moved.path) continue;
		const deps = moved.moves.length > 0 ? moved.moves : collisions(scan.moves, old);
		const link = wikiTarget(scan.after, moved.path);
		if (!link) {
			scan.out.blocked.push(...deps);
			continue;
		}
		const sep = inTableRow(scan.text, start) ? "\\|" : "|";
		const alias = match[4] ? match[4].slice(1) : match[1] === "!" ? "" : target;
		add(scan, start, end, `${match[1]}[[${link}${anchor}${alias ? `${sep}${alias}` : ""}]]`, deps);
	}
}

/** The new URL of a link to `url` and the moves it needs; `null` when it needs none, `url: null` when none can be written. */
function relinkUrl(scan: Scan, url: string, raw: boolean): { url: string | null; moves: number[] } | null {
	if (/^[a-z][a-z0-9+.-]*:|^#/iu.test(url)) return null;
	const target = resolveUrl(scan.before, scan.path, url);
	if (!target) return null;
	const moved = relocate(target.path, scan.moves);
	const moves = [...new Set([...scan.source.moves, ...moved.moves])];
	if (moves.length === 0 || resolveUrl(scan.after, scan.source.path, url)?.path === moved.path) return null;
	const next = urlFor(scan.source.path, moved.path, { ...target, slash: url.startsWith("/"), raw });
	return { url: raw && /[<>]/u.test(next) ? null : next, moves };
}

/** Markdown links and images (`[x](a.md)`, `![x](assets/a.png)`); the edit keeps a leading `!`. */
function markdownRelinks(scan: Scan) {
	for (const match of scan.text.matchAll(MARKDOWN_LINK)) {
		const start = match.index + (match[1]?.length ?? 0);
		const end = match.index + match[0].length;
		if (insideAny(scan.used, start, end)) continue;
		const raw = (match[3] ?? "").startsWith("<");
		const written = raw ? (match[3] ?? "").slice(1, -1) : (match[3] ?? "");
		const hash = written.indexOf("#");
		const url = hash < 0 ? written : written.slice(0, hash);
		const next = relinkUrl(scan, url, raw);
		if (next?.url === null) scan.out.blocked.push(...next.moves);
		else if (next) {
			const full = `${next.url}${hash < 0 ? "" : written.slice(hash)}`;
			add(scan, start, end, `[${match[2]}](${raw ? `<${full}>` : full})`, next.moves);
		}
	}
}

/** `src="…"` and `href="…"` inside an HTML tag. */
function htmlRelinks(scan: Scan) {
	for (const match of scan.text.matchAll(HTML_URL)) {
		const start = match.index;
		const end = start + match[0].length;
		const inTag = scan.text.lastIndexOf("<", start) > scan.text.lastIndexOf(">", start);
		if (!inTag || insideAny(scan.used, start, end)) continue;
		const written = match[3] ?? "";
		const hash = written.indexOf("#");
		const next = relinkUrl(scan, hash < 0 ? written : written.slice(0, hash), false);
		if (!next?.url) {
			if (next) scan.out.blocked.push(...next.moves);
			continue;
		}
		const head = match[0].slice(0, match[0].length - written.length - 1);
		add(scan, start, end, `${head}${next.url}${hash < 0 ? "" : written.slice(hash)}${match[2]}`, next.moves);
	}
}

/**
 * Link edits that keep every link of a note pointing at the same file after the moves: wikilinks
 * (with or without `.md`, embeds included), Markdown links and images, and HTML `src`/`href`, to
 * notes and attachments alike. A link no edit can follow is reported as blocking its moves.
 */
export function createRelinker(before: VaultNotes, moves: readonly TidyMove[]) {
	const after = vaultNotes([...before.paths].map((path) => relocate(path, moves).path));
	return (path: string, text: string): NoteRelinks => {
		const out: NoteRelinks = { edits: [], blocked: [] };
		const used = protectedRanges(text, frontmatterEnd(text));
		const scan: Scan = { before, after, moves, path, source: relocate(path, moves), text, used, out };
		wikiRelinks(scan);
		markdownRelinks(scan);
		htmlRelinks(scan);
		return out;
	};
}

export const relinkEdits = (path: string, text: string, before: VaultNotes, moves: readonly TidyMove[]) =>
	createRelinker(before, moves)(path, text).edits;

/** Every note a move could break a link of. */
export interface RelinkSources {
	/** Notes the plan may rewrite: their planned text and its hash. */
	texts: Map<string, { text: string; hash: string }>;
	/** Notes it may only scan: skipped ones (listed) and other projects' notes (counted, never listed). */
	scans: Map<string, { text: string; listed: boolean }>;
	/** Notes no link check can read; while one exists no move runs. */
	unreadable: { listed: string[]; hidden: number };
}

interface Blockers {
	listed: Set<string>;
	hidden: number;
}

function describe({ listed, hidden }: Blockers): string {
	const paths = [...listed].sort();
	const more = paths.length > 3 ? [`${paths.length - 3} more`] : [];
	return [...paths.slice(0, 3), ...more, ...(hidden > 0 ? [`${hidden} outside this project`] : [])].join(
		", ",
	);
}

function relinkPass(files: VaultNotes, moves: readonly TidyMove[], sources: RelinkSources) {
	const relinker = createRelinker(files, moves);
	const relinks: TidyRelink[] = [];
	const blocked = new Map<number, Blockers>();
	const block = (indexes: number[], path: string, listed: boolean) => {
		for (const index of new Set(indexes)) {
			const entry = blocked.get(index) ?? { listed: new Set<string>(), hidden: 0 };
			if (listed) entry.listed.add(path);
			else entry.hidden++;
			blocked.set(index, entry);
		}
	};
	for (const [path, { text, hash }] of sources.texts) {
		const { edits, blocked: stuck } = relinker(path, text);
		block(stuck, path, true);
		if (edits.length === 0) continue;
		if (onlyLinkSpans(text, applyEdits(text, edits), edits))
			block(
				edits.flatMap((edit) => edit.moves),
				path,
				true,
			);
		else relinks.push({ path, baseHash: hash, base: text, edits });
	}
	for (const [path, { text, listed }] of sources.scans) {
		const { edits, blocked: stuck } = relinker(path, text);
		block([...stuck, ...edits.flatMap((edit) => edit.moves)], path, listed);
	}
	return { relinks, blocked };
}

/**
 * The moves that break no link, with the link edits they need. A move one of whose links cannot be
 * rewritten (a note the plan may not change, an unsafe target, an edit outside its token) is left
 * for the user, and the rest is planned again without it; unreadable notes hold every move back.
 */
export function planRelinks(
	files: VaultNotes,
	moves: readonly TidyMove[],
	sources: RelinkSources,
): { moves: TidyMove[]; relinks: TidyRelink[]; notices: TidyNotice[] } {
	const notice = (move: TidyMove, reason: string, blockers: Blockers): TidyNotice => ({
		path: move.from,
		category: "moves",
		reason,
		detail: describe(blockers),
	});
	const { listed, hidden } = sources.unreadable;
	if (moves.length > 0 && (listed.length > 0 || hidden > 0)) {
		const blockers = { listed: new Set(listed), hidden };
		const notices = moves.map((move) => notice(move, "links-unverifiable", blockers));
		return { moves: [], relinks: [], notices };
	}
	const notices: TidyNotice[] = [];
	let current = [...moves];
	for (;;) {
		const pass = relinkPass(files, current, sources);
		if (pass.blocked.size === 0) return { moves: current, relinks: pass.relinks, notices };
		for (const [index, blockers] of [...pass.blocked].sort(([a], [b]) => a - b)) {
			const move = current[index];
			if (move) notices.push(notice(move, "move-breaks-links", blockers));
		}
		current = current.filter((_move, index) => !pass.blocked.has(index));
	}
}
