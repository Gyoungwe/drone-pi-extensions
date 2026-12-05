import { isMap, isScalar, isSeq, type Node, type Pair, parseDocument, type Scalar } from "yaml";
import type { TidyEdit, TidyNotice } from "./kb-tidy-catalog.js";
import {
	applyEdits,
	frontmatterEnd,
	insideAny,
	lineAt,
	lineEnding,
	protectedRanges,
} from "./kb-tidy-text.js";

/** Obsidian's own field names; Drone-only fields (`schema`, `type`, `project`, `status`) are never written. */
const CANONICAL: Record<string, "title" | "tags" | "aliases" | "cssclasses"> = {
	title: "title",
	tags: "tags",
	tag: "tags",
	aliases: "aliases",
	alias: "aliases",
	cssclasses: "cssclasses",
	cssclass: "cssclasses",
};
const LIST_FIELDS = new Set(["tags", "aliases", "cssclasses"]);

export interface FrontmatterBlock {
	/** Offset of the first raw YAML character (after the opening `---` line). */
	start: number;
	end: number;
	raw: string;
}

export interface TidyResult {
	text: string;
	notices: TidyNotice[];
}

const notice = (path: string, reason: string, detail?: string, line?: number): TidyNotice => ({
	path,
	category: "frontmatter",
	reason,
	...(detail ? { detail } : {}),
	...(line ? { line } : {}),
});

/** The open frontmatter block, `null` when the note has none, `"unclosed"` without a closing line. */
export function frontmatterBlock(text: string): FrontmatterBlock | null | "unclosed" {
	const open = /^---[ \t]*\r?\n/u.exec(text);
	if (!open) return null;
	const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(text.slice(open[0].length));
	if (!close) return "unclosed";
	const start = open[0].length;
	return { start, end: start + close.index, raw: text.slice(start, start + close.index) };
}

/** A YAML scalar that is safe plain inside a flow list, else a JSON (= YAML double-quoted) string. */
export function yamlScalar(value: string, allowSpaces = false): string {
	const plain = allowSpaces
		? /^[\p{L}\p{N}][^:#[\]{},"'&*!|>%@`\r\n]*$/u
		: /^[\p{L}\p{N}_][\p{L}\p{N}_/-]*$/u;
	return plain.test(value) &&
		!/\s$/u.test(value) &&
		!/^(?:\d+(?:\.\d+)?|true|false|null|yes|no|~)$/iu.test(value)
		? value
		: JSON.stringify(value);
}

/** Line-level repairs for YAML the parser rejects: tab indentation and unquoted `: ` in a value. */
function repairLines(raw: string): string {
	return raw
		.split(/(?<=\n)/u)
		.map((line) => {
			const untabbed = line.replace(/^\t+/u, (tabs) => "  ".repeat(tabs.length));
			const pair = /^([A-Za-z_][\w-]*):[ \t]+([^"'[{|>&*!#\s][^\r\n]*?)[ \t]*(\r?\n)?$/u.exec(untabbed);
			if (!pair?.[2]?.includes(": ") || pair[2].includes(" #")) return untabbed;
			return `${pair[1]}: ${JSON.stringify(pair[2])}${pair[3] ?? ""}`;
		})
		.join("");
}

/** `tags: #a #b` parses as an empty value with a comment; it always means a tag list. */
function hashTagLines(raw: string): string {
	return raw.replaceAll(
		/^([ \t]*)(tags?|Tags?|TAGS?)([ \t]*:[ \t]*)(#[^\s#]+(?:[ \t]+#[^\s#]+)*)[ \t]*$/gmu,
		(_all, indent: string, key: string, separator: string, tags: string) =>
			`${indent}${key}${separator}[${tags
				.split(/\s+/u)
				.map((tag) => yamlScalar(tag.slice(1)))
				.join(", ")}]`,
	);
}

function listValues(field: string, node: unknown): string[] | null {
	if (isScalar(node) && typeof node.value === "string")
		return field === "tags" ? node.value.split(/[,\s]+/u).filter(Boolean) : [node.value];
	if (!isSeq(node)) return null;
	const values: string[] = [];
	for (const item of node.items) {
		if (!isScalar(item) || item.value === null || typeof item.value === "object") return null;
		values.push(String(item.value));
	}
	return values;
}

function normalized(field: string, values: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of values) {
		const value = (field === "tags" ? raw.replace(/^#+/u, "") : raw).trim();
		const key = field === "tags" ? value.toLowerCase() : value;
		if (value && !seen.has(key)) {
			seen.add(key);
			out.push(value);
		}
	}
	return out;
}

function renderList(node: unknown, values: string[], source: string, eol: string): string {
	if (isSeq(node) && !node.flow && node.range) {
		const lineStart = source.lastIndexOf("\n", node.range[0] - 1) + 1;
		const indent = " ".repeat(node.range[0] - lineStart);
		return values.map((value) => `- ${yamlScalar(value)}`).join(`${eol}${indent}`);
	}
	return `[${values.map((value) => yamlScalar(value)).join(", ")}]`;
}

function lineSpan(source: string, from: number, to: number): TidyEdit {
	const start = source.lastIndexOf("\n", from - 1) + 1;
	const newline = source.indexOf("\n", Math.max(from, to - 1));
	return { start, end: newline < 0 ? source.length : newline + 1, text: "" };
}

const nodeRange = (node: unknown) => (node as Node | null)?.range ?? null;

/** Renames, merges and normalizes one canonical field's pairs as position-local edits. */
function fieldEdits(field: string, pairs: Pair[], source: string, eol: string): TidyEdit[] | "conflict" {
	if (pairs.length > 1 && !LIST_FIELDS.has(field)) return "conflict";
	const edits: TidyEdit[] = [];
	const [first, ...rest] = pairs as [Pair, ...Pair[]];
	const key = first.key as Scalar;
	const keyRange = nodeRange(key);
	if (keyRange && key.value !== field) edits.push({ start: keyRange[0], end: keyRange[1], text: field });
	if (!LIST_FIELDS.has(field)) return edits;
	const lists = pairs.map((pair) => listValues(field, pair.value));
	if (lists.some((list) => list === null)) return rest.length > 0 ? "conflict" : edits;
	const current = lists.flat() as string[];
	const values = normalized(field, current);
	const valueRange = nodeRange(first.value);
	const changed = rest.length > 0 || values.join("\u0000") !== (lists[0] ?? []).join("\u0000");
	if (changed && valueRange && values.length > 0) {
		edits.push({
			start: valueRange[0],
			// A block sequence's range ends after its last newline; the edit keeps that line break.
			end: valueRange[0] + source.slice(valueRange[0], valueRange[1]).trimEnd().length,
			text: renderList(first.value, values, source, eol),
		});
		for (const pair of rest) {
			const from = nodeRange(pair.key)?.[0] ?? 0;
			edits.push(lineSpan(source, from, nodeRange(pair.value)?.[1] ?? from));
		}
	}
	return edits;
}

/** The first H1 of the body; a `# comment` in code or a comment is not a heading. */
function firstHeading(text: string): string | null {
	const bodyStart = frontmatterEnd(text);
	const guard = protectedRanges(text, bodyStart);
	for (const match of text.slice(bodyStart).matchAll(/^#[ \t]+(.+?)[ \t#]*$/gmu)) {
		const at = bodyStart + match.index;
		if (!insideAny(guard, at, at + match[0].length)) return match[1]?.trim() || null;
	}
	return null;
}

function parseRaw(path: string, raw: string): { source: string; pairs: Pair[] } | TidyNotice {
	let source = hashTagLines(raw);
	let doc = parseDocument(source);
	if (doc.errors.length > 0) {
		source = repairLines(source);
		doc = parseDocument(source);
	}
	const error = doc.errors[0];
	if (error) return notice(path, "frontmatter-unfixable", error.code, (error.linePos?.[0]?.line ?? 0) + 1);
	if (doc.contents === null) return { source, pairs: [] };
	if (!isMap(doc.contents)) return notice(path, "frontmatter-not-mapping");
	return { source, pairs: doc.contents.items as Pair[] };
}

/** Fixes the Obsidian fields of an existing frontmatter block in place; the body is never touched. */
export function tidyFrontmatter(path: string, text: string): TidyResult {
	const block = frontmatterBlock(text);
	if (block === null) return { text, notices: [] };
	if (block === "unclosed") return { text, notices: [notice(path, "frontmatter-unclosed", undefined, 1)] };
	const parsed = parseRaw(path, block.raw);
	if ("reason" in parsed) return { text, notices: [parsed] };
	const { source, pairs } = parsed;
	const eol = lineEnding(text);
	const groups = new Map<string, Pair[]>();
	for (const pair of pairs) {
		const name =
			isScalar(pair.key) && typeof pair.key.value === "string"
				? CANONICAL[pair.key.value.toLowerCase()]
				: undefined;
		if (name) groups.set(name, [...(groups.get(name) ?? []), pair]);
	}
	const edits: TidyEdit[] = [];
	for (const [field, group] of groups) {
		const fieldResult = fieldEdits(field, group, source, eol);
		if (fieldResult === "conflict")
			return { text, notices: [notice(path, "frontmatter-conflict", field, lineAt(text, block.start))] };
		edits.push(...fieldResult);
	}
	const heading = firstHeading(text);
	if (!groups.has("title") && heading)
		edits.push({ start: 0, end: 0, text: `title: ${yamlScalar(heading, true)}${eol}` });
	const raw = applyEdits(source, edits);
	if (raw === block.raw) return { text, notices: [] };
	const check = parseDocument(raw).errors[0];
	if (check) return { text, notices: [notice(path, "frontmatter-unfixable", check.code)] };
	return { text: text.slice(0, block.start) + raw + text.slice(block.end), notices: [] };
}
