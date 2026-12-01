import { applyFixes, type LintError } from "markdownlint";
import { lint } from "markdownlint/sync";

/**
 * Whitespace-only markdownlint rules that are safe for Chinese Obsidian notes: trailing spaces
 * (two-space hard breaks kept), repeated blank lines, spaces after `#`, blank lines around
 * headings and the final newline. Line length (MD013), heading-space insertion (MD018, which would
 * turn `#tag` lines into headings) and every rule that rewrites characters stay off.
 */
const CONFIG = {
	default: false,
	MD009: { br_spaces: 2 },
	MD012: { maximum: 1, code_blocks: false },
	MD019: true,
	MD022: true,
	MD047: true,
} as const;

/** A fix that only inserts or deletes whitespace; anything else (such as a `>` line) is dropped. */
function whitespaceOnly(error: LintError, lines: string[]): boolean {
	const fix = error.fixInfo;
	if (!fix) return false;
	if (fix.insertText !== undefined && !/^\s*$/u.test(fix.insertText)) return false;
	const line = lines[(fix.lineNumber ?? error.lineNumber) - 1] ?? "";
	if (fix.deleteCount === -1) return /^\s*$/u.test(line);
	const from = (fix.editColumn ?? 1) - 1;
	return /^\s*$/u.test(line.slice(from, from + Math.max(0, fix.deleteCount ?? 0)));
}

export function tidyFormat(text: string): string {
	const errors = lint({ strings: { note: text }, config: CONFIG }).note ?? [];
	const lines = text.split(/\r?\n/u);
	const fixes = errors.filter((error) => whitespaceOnly(error, lines));
	return fixes.length > 0 ? applyFixes(text, fixes) : text;
}
