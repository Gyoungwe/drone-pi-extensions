import { createHash } from "node:crypto";
import type { TidyEdit } from "./kb-tidy-catalog.js";

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** The file's dominant line ending; ties and single-line files use LF. */
export function lineEnding(text: string): "\n" | "\r\n" {
	const crlf = text.match(/\r\n/gu)?.length ?? 0;
	const lf = (text.match(/\n/gu)?.length ?? 0) - crlf;
	return crlf > lf ? "\r\n" : "\n";
}

/** Only a file that mixes CRLF and bare LF is unified; a pure CRLF file stays as it is. */
export function unifyMixedLineEndings(text: string): string {
	const crlf = text.match(/\r\n/gu)?.length ?? 0;
	const lf = (text.match(/\n/gu)?.length ?? 0) - crlf;
	if (crlf === 0 || lf === 0) return text;
	return text.replaceAll(/\r?\n/gu, lineEnding(text));
}

/**
 * `[[target#anchor|alias]]`, optionally `!`-embedded. A `\`-escaped `[[` is text, and no part
 * spans a `[`, which also keeps a scan of a bracket-heavy line linear.
 */
export const WIKI_LINK = /(?<!\\)(!?)\[\[([^[\]|#\n]+)((?:#[^[\]|\n]*)?)((?:\|[^[\]\n]*)?)\]\]/gu;

export const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/**
 * Character ranges a rewrite must never touch: the frontmatter block, fenced code (also inside
 * quotes and callouts), indented code, `$$` math, inline code, inline math, Obsidian `%% %%` and
 * HTML comments. Over-protecting only leaves a link for the user; under-protecting edits code.
 */
export function protectedRanges(text: string, bodyStart: number): Array<[number, number]> {
	const ranges: Array<[number, number]> = bodyStart > 0 ? [[0, bodyStart]] : [];
	const patterns = [
		/^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^(?:[ \t]*>)*[ \t]*\1[ \t]*$|(?![\s\S]))/gmu,
		/(?<=^|\n[ \t]*\r?\n)(?:(?: {4}|\t)[^\n]*(?:\n|(?![\s\S])))+/gu,
		/<!--[\s\S]*?(?:-->|(?![\s\S]))/gu,
		/\$\$[\s\S]*?\$\$/gu,
		/%%[\s\S]*?%%/gu,
		/(`+)[^`\n][\s\S]*?\1/gu,
		/\$[^$\n]+\$/gu,
	];
	for (const pattern of patterns)
		for (const match of text.slice(bodyStart).matchAll(pattern)) {
			const start = bodyStart + match.index;
			if (!ranges.some(([from, to]) => start >= from && start < to))
				ranges.push([start, start + match[0].length]);
		}
	return ranges;
}

export const insideAny = (ranges: Array<[number, number]>, start: number, end: number) =>
	ranges.some(([from, to]) => start < to && end > from);

/** Applies non-overlapping edits from the end so earlier offsets stay valid. */
export function applyEdits(text: string, edits: readonly TidyEdit[]): string {
	let out = text;
	for (const edit of [...edits].sort((a, b) => b.start - a.start))
		out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
	return out;
}

/** Where the note body starts: after a closed frontmatter block, else 0. */
export function frontmatterEnd(text: string): number {
	const open = /^---[ \t]*\r?\n/u.exec(text);
	if (!open) return 0;
	const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(text.slice(open[0].length));
	return close ? open[0].length + close.index + close[0].length : 0;
}

interface Row {
	start: number;
	/** The blockquote / callout markers before the row, spaces removed. */
	quote: string;
	cells: string;
}

function rowAt(text: string, start: number): Row {
	const end = text.indexOf("\n", start);
	const line = text.slice(start, end < 0 ? text.length : end).replace(/\r$/u, "");
	const quote = /^(?:[ \t]*>)*/u.exec(line)?.[0] ?? "";
	return { start, quote: quote.replaceAll(/[ \t]/gu, ""), cells: line.slice(quote.length) };
}

const previousRow = (text: string, start: number) =>
	start === 0 ? null : rowAt(text, start === 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1);
const isDelimiter = (row: Row) =>
	row.cells.includes("|") && /^\|?(?:[ \t]*:?-+:?[ \t]*\|)*[ \t]*:?-+:?[ \t]*\|?$/u.test(row.cells.trim());

/**
 * True when `index` sits on a GFM table row (outer pipes optional, inside quotes and callouts
 * too), where an unescaped `|` in a wikilink splits the cell: the header row before a delimiter
 * row, or any row of the same block below one.
 */
export function inTableRow(text: string, index: number): boolean {
	const here = rowAt(text, text.lastIndexOf("\n", index - 1) + 1);
	const sameBlock = (row: Row | null): row is Row =>
		row !== null && row.quote === here.quote && row.cells.trim() !== "";
	const nextStart = text.indexOf("\n", here.start) + 1;
	if (nextStart > 0 && here.cells.includes("|")) {
		const next = rowAt(text, nextStart);
		if (sameBlock(next) && isDelimiter(next)) return true;
	}
	for (let row: Row | null = here; sameBlock(row); ) {
		const above = previousRow(text, row.start);
		if (row !== here && isDelimiter(row)) return sameBlock(above) && above.cells.includes("|");
		row = above;
	}
	return false;
}
