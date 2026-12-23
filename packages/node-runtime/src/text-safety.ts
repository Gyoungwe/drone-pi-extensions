/**
 * Unified control-character guards covering C0 (U+0000–U+001F), DEL (U+007F),
 * and C1 (U+0080–U+009F) control characters.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
export const CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
export const CONTROL_CHAR_OR_LINE_SEP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;

export interface HasControlCharOptions {
	/** Allow HT (`\t`), LF (`\n`), and CR (`\r`) while still rejecting all other C0/DEL/C1 controls. */
	readonly allowTabNewline?: boolean;
	/** Also reject Unicode line/paragraph separators U+2028 and U+2029. */
	readonly includeLineSeparators?: boolean;
}

export function hasControlChar(value: string, options?: HasControlCharOptions): boolean {
	if (options?.allowTabNewline) {
		if (CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE.test(value)) return true;
		return Boolean(options.includeLineSeparators && /[\u2028\u2029]/u.test(value));
	}
	return options?.includeLineSeparators
		? CONTROL_CHAR_OR_LINE_SEP_RE.test(value)
		: CONTROL_CHAR_RE.test(value);
}

export function isDisallowedControlOrInvisible(cp: number): boolean {
	if (cp <= 0x08 || cp === 0x0b || cp === 0x0c) return true;
	if (cp >= 0x0e && cp <= 0x1f) return true;
	if (cp >= 0x7f && cp <= 0x9f) return true;
	if (cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x180e) return true;
	if (cp >= 0x200b && cp <= 0x200f) return true;
	if (cp >= 0x202a && cp <= 0x202e) return true;
	if (cp >= 0x2060 && cp <= 0x206f) return true;
	if (cp === 0xfeff || (cp >= 0xfff9 && cp <= 0xfffb)) return true;
	return cp >= 0xe0000 && cp <= 0xe007f;
}

export function stripControlAndInvisible(raw: string): string {
	let out = "";
	for (const ch of raw) {
		const cp = ch.codePointAt(0);
		if (cp !== undefined && !isDisallowedControlOrInvisible(cp)) out += ch;
	}
	return out;
}
