import { isMap, isScalar, parseDocument } from "yaml";
import type { TidyEdit } from "./kb-tidy-catalog.js";
import { frontmatterBlock, type TidyResult, yamlScalar } from "./kb-tidy-frontmatter.js";
import { applyEdits, lineEnding } from "./kb-tidy-text.js";

const PROPERTY = /^[ \t]*(?:- )?([A-Za-z][\w-]*)::[ \t]?(.*?)[ \t]*\r?$/u;
/** Logseq's page-property names mapped to Obsidian's; any other key keeps its own name. */
const FIELD: Record<string, string> = { tags: "tags", alias: "aliases", aliases: "aliases", title: "title" };

export interface PropertyBlock {
	/** The removed span of the note text: the property lines and one blank line after them. */
	start: number;
	end: number;
	properties: Array<[string, string]>;
}

/** The contiguous `key:: value` lines at the top of the body (after any frontmatter). */
export function propertyBlock(text: string): PropertyBlock | null {
	const block = frontmatterBlock(text);
	if (block === "unclosed") return null;
	const newline = block ? text.indexOf("\n", block.end) : -1;
	const start = !block ? 0 : newline < 0 ? text.length : newline + 1;
	const properties: Array<[string, string]> = [];
	let end = start;
	for (const line of text.slice(start).split(/(?<=\n)/u)) {
		const match = PROPERTY.exec(line.replace(/\n$/u, ""));
		if (!match) {
			if (properties.length > 0 && /^[ \t]*\r?\n$/u.test(line)) end += line.length;
			break;
		}
		properties.push([match[1] ?? "", match[2] ?? ""]);
		end += line.length;
	}
	return properties.length > 0 ? { start, end, properties } : null;
}

function listItems(value: string): string[] {
	const items: string[] = [];
	for (const match of value.matchAll(/#?\[\[([^\]]+)\]\]|#?([^,\s[\]#][^,[\]]*?)(?=\s*(?:,|$|\[\[|#))/gu)) {
		const item = (match[1] ?? match[2] ?? "").trim();
		if (item && !items.includes(item)) items.push(item);
	}
	return items;
}

function yamlValue(field: string, value: string): string {
	if (field === "tags" || field === "aliases")
		return `[${listItems(value)
			.map((item) => yamlScalar(item))
			.join(", ")}]`;
	return /^(?:true|false|\d+(?:\.\d+)?)$/u.test(value) ? value : yamlScalar(value, true);
}

function sameValue(field: string, current: unknown, value: string): boolean {
	if (field === "tags" || field === "aliases") {
		const list = Array.isArray(current) ? current.map(String) : typeof current === "string" ? [current] : [];
		return list.join("\u0000") === listItems(value).join("\u0000");
	}
	return String(current) === value;
}

/**
 * Moves a Logseq page-property block into frontmatter (`tags::`, `alias::`, `title::` become the
 * Obsidian fields, others keep their key) and deletes the block. A key the frontmatter already
 * holds with another value is a conflict the user resolves by hand.
 */
export function tidyLogseqProperties(
	path: string,
	text: string,
): TidyResult & { removed: PropertyBlock | null } {
	const found = propertyBlock(text);
	if (!found) return { text, notices: [], removed: null };
	const eol = lineEnding(text);
	const block = frontmatterBlock(text);
	const existing = new Map<string, unknown>();
	if (block && block !== "unclosed") {
		const doc = parseDocument(block.raw);
		if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents)))
			return {
				text,
				notices: [{ path, category: "logseq", reason: "frontmatter-unfixable" }],
				removed: null,
			};
		const data = (doc.toJS() ?? {}) as Record<string, unknown>;
		for (const pair of doc.contents?.items ?? [])
			if (isScalar(pair.key))
				existing.set(String(pair.key.value).toLowerCase(), data[String(pair.key.value)]);
	}
	const lines: string[] = [];
	for (const [key, value] of found.properties) {
		const field = FIELD[key.toLowerCase()] ?? key;
		const lowerField = field.toLowerCase();
		const current = existing.get(lowerField);
		if (current === undefined) {
			lines.push(`${field}: ${yamlValue(field, value)}${eol}`);
			existing.set(lowerField, field === "tags" || field === "aliases" ? listItems(value) : value);
		} else if (!sameValue(field, current, value))
			return {
				text,
				notices: [{ path, category: "logseq", reason: "property-conflict", detail: key }],
				removed: null,
			};
	}
	const edits: TidyEdit[] = [{ start: found.start, end: found.end, text: "" }];
	if (block && block !== "unclosed") edits.push({ start: block.end, end: block.end, text: lines.join("") });
	else edits.push({ start: 0, end: 0, text: `---${eol}${lines.join("")}---${eol}` });
	const updated = applyEdits(text, edits);
	const nextBlock = frontmatterBlock(updated);
	if (!nextBlock || nextBlock === "unclosed" || parseDocument(nextBlock.raw).errors.length > 0)
		return { text, notices: [{ path, category: "logseq", reason: "frontmatter-unfixable" }], removed: null };
	return { text: updated, notices: [], removed: found };
}
