import { contentHash } from "./ingest-identity.js";
import type { TidyEdit } from "./kb-tidy-catalog.js";
import { frontmatterEnd, insideAny, protectedRanges } from "./kb-tidy-text.js";

/** `null` when the invariant holds, else a short reason for the skipped-file list. */
export type InvariantCheck = string | null;

/** Frontmatter and encoding work must leave the note body hash (`contentHash`) unchanged. */
export function bodyHashKept(before: string, after: string): InvariantCheck {
	return contentHash(before) === contentHash(after) ? null : "body-hash-changed";
}

const LINK_TOKEN =
	/^(?:\[[^\]\n]*\]\([^)\n]+\)|!?\[\[[^\]\n]+\]\]|(?:src|href)[ \t]*=[ \t]*(["'])[^"'<>\n]*\1)$/iu;

/**
 * Link rewrites may only change the link tokens they name: every edit must replace exactly one
 * whole `[x](y)`, `[[y]]` or HTML `src="y"` token outside protected ranges, and every character outside the edits
 * must be identical. The walk compares `after` independently instead of re-applying the edits.
 */
export function onlyLinkSpans(before: string, after: string, edits: readonly TidyEdit[]): InvariantCheck {
	const guard = protectedRanges(before, frontmatterEnd(before));
	let from = 0;
	let at = 0;
	for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
		if (edit.start < from) return "overlapping-link-edits";
		if (insideAny(guard, edit.start, edit.end)) return "edit-in-protected-range";
		if (!LINK_TOKEN.test(before.slice(edit.start, edit.end)) || !LINK_TOKEN.test(edit.text))
			return "edit-outside-link";
		const kept = before.slice(from, edit.start);
		if (after.slice(at, at + kept.length) !== kept) return "text-outside-links-changed";
		at += kept.length;
		if (after.slice(at, at + edit.text.length) !== edit.text) return "text-outside-links-changed";
		at += edit.text.length;
		from = edit.end;
	}
	return after.slice(at) === before.slice(from) ? null : "text-outside-links-changed";
}

/** The Logseq block move: the body equals the old body minus the removed property lines. */
export function onlyBlockRemoved(
	before: string,
	after: string,
	removed: { start: number; end: number },
): InvariantCheck {
	const lines = before.slice(removed.start, removed.end).split(/\r?\n/u).filter(Boolean);
	if (!lines.every((line) => /^[ \t]*(?:- )?[A-Za-z][\w-]*::/u.test(line)))
		return "removed-non-property-line";
	const expected = before.slice(0, removed.start) + before.slice(removed.end);
	return contentHash(expected) === contentHash(after) ? null : "body-changed-beyond-properties";
}

/** Formatting may only insert or delete whitespace. */
export function whitespaceOnly(before: string, after: string): InvariantCheck {
	return before.replaceAll(/\s+/gu, "") === after.replaceAll(/\s+/gu, "")
		? null
		: "format-changed-characters";
}
