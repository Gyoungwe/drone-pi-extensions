import { stripBom } from "@gyoungwe/node-runtime/json-guard";
import { analyse } from "chardet";
import type { TidyCategory, TidyEdit, TidyNotice } from "./kb-tidy-catalog.js";
import { tidyFormat } from "./kb-tidy-format.js";
import { frontmatterBlock, tidyFrontmatter } from "./kb-tidy-frontmatter.js";
import { linkRewrites, type VaultNotes } from "./kb-tidy-links.js";
import { tidyLogseqProperties } from "./kb-tidy-logseq.js";
import { applyEdits, sha256, unifyMixedLineEndings } from "./kb-tidy-text.js";
import {
	bodyHashKept,
	type InvariantCheck,
	onlyBlockRemoved,
	onlyLinkSpans,
	whitespaceOnly,
} from "./kb-tidy-verify.js";

/** Below this chardet confidence a non-UTF-8 file is listed instead of converted. */
const MIN_CONFIDENCE = 60;

export type DecodedNote =
	| { ok: true; text: string; encoding: string | null }
	| { ok: false; encoding: string | null; detail: string };

/**
 * Strict UTF-8 first. Otherwise chardet's best guess, decoded strictly by the runtime's own
 * TextDecoder; an unsure guess or a decoder error is reported instead of guessed through.
 */
export function decodeStrict(bytes: Uint8Array): DecodedNote {
	try {
		return {
			ok: true,
			encoding: null,
			text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
		};
	} catch {
		const best = analyse(bytes)[0];
		if (!best || best.confidence < MIN_CONFIDENCE)
			return { ok: false, encoding: best?.name ?? null, detail: `confidence ${best?.confidence ?? 0}` };
		try {
			const text = new TextDecoder(best.name, { fatal: true, ignoreBOM: true }).decode(bytes);
			return { ok: true, encoding: best.name, text };
		} catch (error) {
			return { ok: false, encoding: best.name, detail: (error as Error).message };
		}
	}
}

export interface StageOutput {
	text: string;
	notices: TidyNotice[];
	/** Link stages name the exact token edits they made. */
	edits?: TidyEdit[];
	/** The Logseq stage names the property block it removed. */
	removed?: { start: number; end: number } | null;
}

/** One category's rewrite of a BOM-free note text; the pipeline, not the stage, checks its invariant. */
export interface TidyStage {
	category: Exclude<TidyCategory, "encoding" | "moves">;
	run(path: string, text: string, notes: VaultNotes): StageOutput;
}

/** True when the note is an Obsidian Excalidraw markdown file whose body must never be reformatted. */
export function isExcalidrawNote(text: string): boolean {
	const block = frontmatterBlock(text);
	if (!block || block === "unclosed") return false;
	return /^[ \t]*excalidraw-plugin[ \t]*:/mu.test(block.raw);
}

export const TIDY_STAGES: readonly TidyStage[] = [
	{ category: "frontmatter", run: (path, text) => tidyFrontmatter(path, text) },
	{ category: "logseq", run: (path, text) => tidyLogseqProperties(path, text) },
	{
		category: "links",
		run(path, text, notes) {
			const { edits, notices } = linkRewrites(path, text, notes);
			return { text: applyEdits(text, edits), notices, edits };
		},
	},
	{
		category: "format",
		run: (_path, text) => ({ text: isExcalidrawNote(text) ? text : tidyFormat(text), notices: [] }),
	},
];

/**
 * The invariant of each category over the stage's input and output. Everything except links,
 * Logseq blocks and formatting keeps the body hash; links change only their own tokens; a Logseq
 * block is only removed; formatting only touches whitespace.
 */
function verifyStage(category: TidyStage["category"], before: string, out: StageOutput): InvariantCheck {
	if (out.text === before) return null;
	if (category === "links") return onlyLinkSpans(before, out.text, out.edits ?? []);
	if (category === "logseq")
		return out.removed ? onlyBlockRemoved(before, out.text, out.removed) : "unexplained-change";
	if (category === "format") return whitespaceOnly(before, out.text);
	return bodyHashKept(before, out.text);
}

export interface NoteTidy {
	/** The decoded current text (BOM kept), or null when it could not be decoded with confidence. */
	before: string | null;
	after: string | null;
	encoding: string | null;
	categories: TidyCategory[];
	notices: TidyNotice[];
	skipped: TidyNotice | null;
}

const skip = (path: string, category: TidyCategory, reason: string, detail?: string): TidyNotice => ({
	path,
	category,
	reason,
	...(detail ? { detail } : {}),
});

/**
 * The whole rewrite of one note: encoding first, then each selected stage in order. Every stage is
 * checked against its own invariant; one violation rejects the file and lists it as skipped.
 */
export function tidyNote(
	path: string,
	bytes: Uint8Array,
	notes: VaultNotes,
	selected: ReadonlySet<TidyCategory>,
	stages: readonly TidyStage[] = TIDY_STAGES,
): NoteTidy {
	const decoded = decodeStrict(bytes);
	if (!decoded.ok)
		return {
			before: null,
			after: null,
			encoding: decoded.encoding,
			categories: [],
			notices: [],
			skipped: skip(path, "encoding", "encoding-uncertain", decoded.detail),
		};
	const before = decoded.text;
	let text = stripBom(before);
	const bom = text.length !== before.length;
	const encoding = selected.has("encoding");
	const categories: TidyCategory[] = [];
	if (encoding) {
		const unified = unifyMixedLineEndings(text);
		const check = bodyHashKept(text, unified);
		if (check)
			return {
				before,
				after: null,
				encoding: decoded.encoding,
				categories,
				notices: [],
				skipped: skip(path, "encoding", "invariant-violated", check),
			};
		if (decoded.encoding || bom || unified !== text) categories.push("encoding");
		text = unified;
	}
	const notices: TidyNotice[] = [];
	for (const stage of stages) {
		if (!selected.has(stage.category)) continue;
		const out = stage.run(path, text, notes);
		const check = verifyStage(stage.category, text, out);
		if (check)
			return {
				before,
				after: null,
				encoding: decoded.encoding,
				categories,
				notices,
				skipped: skip(path, stage.category, "invariant-violated", check),
			};
		notices.push(...out.notices);
		if (out.text !== text) categories.push(stage.category);
		text = out.text;
	}
	const after = (bom && !encoding ? "\uFEFF" : "") + text;
	if (sha256(after) === sha256(bytes))
		return { before, after: null, encoding: decoded.encoding, categories: [], notices, skipped: null };
	if (decoded.encoding && !encoding)
		return {
			before,
			after: null,
			encoding: decoded.encoding,
			categories: [],
			notices,
			skipped: skip(path, "encoding", "non-utf8-needs-encoding", decoded.encoding),
		};
	return { before, after, encoding: decoded.encoding, categories, notices, skipped: null };
}
