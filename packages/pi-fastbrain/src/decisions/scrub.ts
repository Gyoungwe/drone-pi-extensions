/**
 * Deterministic clean-up of a command before it is sent to the decision service. Only the outbound copy
 * changes; rules and execution keep the original. Every pattern is linear, so 100k-char input stays fast.
 * Secrets go before bodies are cut, so a kept head never holds part of a secret.
 */

import {
	REDACTED,
	redactSecrets,
	type SecretKind,
	type TokenKind,
} from "@gyoungwe/node-runtime/scrub-secrets";

type BodyKind = "control" | "heredoc" | "hereString" | "longLiteral" | "longArguments";
export type ScrubKind = BodyKind | SecretKind | TokenKind;

export interface ScrubResult {
	readonly text: string;
	/** How many replacements of each kind; never the replaced text. */
	readonly counts: Readonly<Partial<Record<ScrubKind, number>>>;
}

export { REDACTED };
/**
 * Quoted text, or echo/printf arguments quoted or not, longer than this is data, not an argument:
 * file names, options and regexes stay visible.
 */
export const LONG_LITERAL_LIMIT = 200;
const LITERAL_HEAD = 40;
/** Placeholders can lengthen tiny matches; output never exceeds input by more than this. */
export const SCRUB_SLACK = 64;

const omitted = (chars: number) => `[content omitted, ${chars} chars]`;

type Counter = (kind: ScrubKind) => void;
const isControl = (code: number) =>
	(code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);

/** Index after the CSI sequence (`[`, parameters, final byte) an ESC introduces at `i`; OSC text stays visible. */
function csiEnd(text: string, i: number): number {
	if (text[i] !== "[") return i;
	let j = i + 1;
	while (j < text.length && j < i + 64 && !/[@-~]/.test(text.charAt(j))) j++;
	return Math.min(j + 1, text.length);
}

/** Drop C0/C1 controls except tab and newline, ESC together with its sequence. */
function stripControls(text: string, count: Counter): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (!isControl(code)) {
			out += text[i++];
			continue;
		}
		count("control");
		i = code === 0x1b ? csiEnd(text, i + 1) : i + 1;
	}
	return out;
}

const HEREDOC_OPERATOR = /(?<!<)<<(?!<)(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z0-9_.@%+-]+))/g;

/** Replace heredoc bodies; the operator, delimiter and closing line stay so the write is still visible. */
function scrubHeredocs(text: string, count: Counter): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	const closes = (line: string, delimiter: string, tabs: boolean) =>
		(tabs ? line.replace(/^\t+/, "") : line) === delimiter;
	while (i < lines.length) {
		const line = lines[i++] ?? "";
		out.push(line);
		for (const match of line.matchAll(HEREDOC_OPERATOR)) {
			const delimiter = match[2] ?? match[3] ?? match[4] ?? "";
			const stripTabs = match[1] === "-";
			const start = i;
			while (i < lines.length && !closes(lines[i] ?? "", delimiter, stripTabs)) i++;
			if (i > start) {
				count("heredoc");
				out.push(omitted(lines.slice(start, i).join("\n").length));
			}
			if (i < lines.length) out.push(lines[i++] ?? "");
		}
	}
	return out.join("\n");
}

/** Index of the quote closing the one at `open`, or the text length when it never closes. */
function closingQuote(text: string, open: number): number {
	const quote = text[open];
	const escapes = quote === '"' || text[open - 1] === "$"; // "…" and $'…' take backslash escapes
	let j = open + 1;
	while (j < text.length && text[j] !== quote) j += text[j] === "\\" && escapes ? 2 : 1;
	return Math.min(j, text.length);
}

/** Replace the word after each `<<<`: a quoted string up to its closing quote, or a bare word. */
function scrubHereStrings(text: string, count: Counter): string {
	let out = "";
	let at = 0;
	for (let op = text.indexOf("<<<"); op >= 0; op = text.indexOf("<<<", at)) {
		const word = /[ \t]*(\$?(['"])|[^\s;&|)]*)/y;
		word.lastIndex = op + 3;
		const [lead, , quote] = word.exec(text) ?? ["", "", undefined];
		const from = op + 3 + lead.length - (quote ? 1 : 0);
		const end = quote ? Math.min(closingQuote(text, from) + 1, text.length) : op + 3 + lead.length;
		const start = op + 3 + (lead.length - lead.trimStart().length);
		out += text.slice(at, start);
		if (end > start) {
			count("hereString");
			out += omitted(end - start);
		}
		at = end;
	}
	return out + text.slice(at);
}

/** Keep the head of quoted strings longer than LONG_LITERAL_LIMIT; the rest becomes a placeholder. */
function scrubLongLiterals(text: string, count: Counter): string {
	let out = "";
	let at = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\") i++;
		else if (text[i] === "'" || text[i] === '"') {
			const close = closingQuote(text, i);
			const body = text.slice(i + 1, close);
			if (body.length > LONG_LITERAL_LIMIT) {
				count("longLiteral");
				out += `${text.slice(at, i + 1)}${body.slice(0, LITERAL_HEAD)}[${body.length - LITERAL_HEAD} more chars omitted]`;
				at = close;
			}
			i = close;
		}
	}
	return out + text.slice(at);
}

const ECHO = /(?:^|[\s;&|(`])(?:echo|printf)[ \t]+/g;

/** Index where the arguments starting at `from` end: an unquoted `;&|<>()` or newline. */
function argumentsEnd(text: string, from: number): number {
	let j = from;
	while (j < text.length && !";&|<>()\n`".includes(text.charAt(j))) {
		if (text[j] === "'" || text[j] === '"') j = closingQuote(text, j) + 1;
		else j += text[j] === "\\" ? 2 : 1;
	}
	return Math.min(j, text.length);
}

/** echo/printf arguments longer than LONG_LITERAL_LIMIT, quoted or not, keep only their head. */
function scrubLongArguments(text: string, count: Counter): string {
	let out = "";
	let at = 0;
	for (const match of text.matchAll(ECHO)) {
		const from = match.index + match[0].length;
		if (from < at) continue;
		const end = argumentsEnd(text, from);
		if (end - from <= LONG_LITERAL_LIMIT) continue;
		count("longArguments");
		out += `${text.slice(at, from + LITERAL_HEAD)}[${end - from - LITERAL_HEAD} more chars omitted]`;
		at = end;
	}
	return out + text.slice(at);
}

/** Scrub one outbound command. Pure; any input yields text at most SCRUB_SLACK longer. */
export function scrubCommand(input: string): ScrubResult {
	const counts: Partial<Record<ScrubKind, number>> = {};
	const count: Counter = (kind) => {
		counts[kind] = (counts[kind] ?? 0) + 1;
	};
	// A backslash-newline is a line continuation; joined, a flag and its value can't straddle lines.
	const visible = stripControls(input.replaceAll("\r\n", "\n"), count).replaceAll("\\\n", "");
	const bodies = scrubHereStrings(scrubHeredocs(visible, count), count);
	const text = scrubLongArguments(scrubLongLiterals(redactSecrets(bodies, count), count), count);
	return { text: text.slice(0, input.length + SCRUB_SLACK), counts };
}
