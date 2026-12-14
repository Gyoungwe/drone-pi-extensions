import type { Tool } from "@earendil-works/pi-ai";

export const PI_TOOL_OPEN = "<pi_tool>";
export const PI_TOOL_CLOSE = "</pi_tool>";
export const STUTTER_LEAD_LIMIT = 240;
const STUTTER_SPAN_LIMIT = 600;
const STUTTER_JSON_PREFIX_LIMIT = 280;
const leadingJunkRe = /^\s*[\]},×]/u;
const leadingJsonDraftCueRe = /(?:"name"|oops|emit|tool)/iu;
const stutterCueRe =
	/^(?:wait\b|oops\b|sorry\b|hold on\b|no[,!:]|actually\b|don'?t\b|do not\b|never\b|just\b|emit\b|output\b|use\b|put\b|stop\b|my bad\b|scratch that\b|ignore\b|let me\b|i shouldn'?t\b|i should\b)/iu;
const stutterMetaRe = /(?:pi_tool|emit\s+only|output\s+only|don'?t\s+put|oops|wait:|`{2,}|<\/)/iu;
const validToolNameRe = /^[a-zA-Z0-9_.:-]{1,128}$/u;
const validEscapeChars = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
const hex4Re = /^[0-9a-fA-F]{4}$/u;

export interface ParsedToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

export interface ParseToolCallsResult {
	calls: ParsedToolCall[];
	invalid: number;
	prose: string;
	truncated: boolean;
}

export interface BalancedJsonResult {
	json?: string;
	endIndex?: number;
	hadOpeningFence?: boolean;
	unclosed: boolean;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function repairToolJsonString(raw: string): string {
	let out = "";
	let inString = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i] ?? "";
		if (!inString) {
			if (ch === '"') inString = true;
			out += ch;
			continue;
		}
		if (ch === '"') {
			inString = false;
			out += ch;
			continue;
		}
		if (ch === "\\") {
			const next = raw[i + 1];
			if (next !== undefined && validEscapeChars.has(next)) {
				out += `\\${next}`;
				i++;
			} else if (next === "u" && hex4Re.test(raw.slice(i + 2, i + 6))) {
				out += raw.slice(i, i + 6);
				i += 5;
			} else {
				// Double-escape non-JSON backslashes (e.g. LaTeX \alpha, \mu, \le, \pm, \_, \%)
				out += "\\\\";
			}
			continue;
		}
		if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else out += ch;
	}
	return out;
}

export function parseToolJson(raw: string): unknown {
	const trimmed = raw.trim();
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return JSON.parse(repairToolJsonString(trimmed)) as unknown;
	}
}

function hasUnclosedJson(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed) return false;
	let inString = false;
	let escaped = false;
	let depth = 0;
	for (const ch of trimmed) {
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{" || ch === "[") depth++;
		else if (ch === "}" || ch === "]") depth--;
	}
	return inString || depth > 0;
}

function toToolCall(data: unknown, tools: readonly Tool[]): ParsedToolCall | undefined {
	if (!isPlainObject(data) || typeof data.name !== "string") return undefined;
	const name = data.name.trim();
	if (!name) return undefined;
	if (!validToolNameRe.test(name) && !tools.some((t) => t.name === name)) return undefined;
	const args = data.arguments === undefined ? {} : data.arguments;
	if (!isPlainObject(args)) return undefined;
	return { name, arguments: args };
}

function tryParseCall(raw: string, tools: readonly Tool[]): ParsedToolCall | undefined {
	try {
		return toToolCall(parseToolJson(raw), tools);
	} catch {
		return undefined;
	}
}

function stripSpans(text: string, spans: readonly (readonly [number, number])[]): string {
	if (spans.length === 0) return text;
	let out = "";
	let cursor = 0;
	for (const [start, end] of spans) {
		if (start > cursor) out += text.slice(cursor, start);
		if (end > cursor) cursor = end;
	}
	if (cursor < text.length) out += text.slice(cursor);
	return out;
}

function startsWithToolMarker(text: string): boolean {
	const trimmed = text.trimStart();
	if (trimmed.startsWith(PI_TOOL_OPEN)) return true;
	return trimmed
		.replace(/^`{1,3}[^\n]*\n/u, "")
		.trimStart()
		.startsWith(PI_TOOL_OPEN);
}

export function extractBalancedJsonObject(text: string, fromIndex: number): BalancedJsonResult {
	let pos = fromIndex;
	while (pos < text.length && /\s/u.test(text[pos] ?? "")) pos++;
	const fenceMatch = /^`{1,3}[^\n]*(?:\r?\n|$)/u.exec(text.slice(pos));
	let hadOpeningFence = false;
	if (fenceMatch) {
		hadOpeningFence = true;
		pos += fenceMatch[0].length;
		while (pos < text.length && /\s/u.test(text[pos] ?? "")) pos++;
	}
	if (pos >= text.length) return { unclosed: true, hadOpeningFence };
	if (text[pos] !== "{") return { unclosed: false, hadOpeningFence };
	let depth = 0;
	let inString = false;
	for (let i = pos; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				return { json: text.slice(pos, i + 1), endIndex: i + 1, hadOpeningFence, unclosed: false };
			}
		}
	}
	return { unclosed: true, hadOpeningFence };
}

function hasUnmatchedFenceBefore(text: string, index: number): boolean {
	const matches = text.slice(0, index).match(/```/gu);
	return (matches?.length ?? 0) % 2 === 1;
}

function consumeTrailingClose(text: string, index: number, consumeFence: boolean): number {
	let pos = index;
	const closingFenceRe = /^\s*`{1,3}(?=[ \t]*(?:\r?\n|$|<\/))/u;
	if (consumeFence) {
		const fence = closingFenceRe.exec(text.slice(pos));
		if (fence) pos += fence[0].length;
	}
	const closeTag = /^\s*<\/[a-zA-Z_][a-zA-Z0-9_:-]*\s*>/u.exec(text.slice(pos));
	if (closeTag) pos += closeTag[0].length;
	if (consumeFence) {
		const fenceAfter = closingFenceRe.exec(text.slice(pos));
		if (fenceAfter) pos += fenceAfter[0].length;
	}
	return pos;
}

interface BlockOutcome {
	call?: ParsedToolCall;
	span?: [number, number];
	invalid?: boolean;
	unclosed?: boolean;
	nextCursor: number;
}

export function isRecoverablePiToolError(error: unknown): boolean {
	return /\b(?:invalid|truncated)_pi_tool\b/u.test(String(error));
}

function isJsonTailResidue(tail: string): boolean {
	const trimmed = tail.trim();
	return trimmed.length === 0 || /^[\]},":`\\<]/u.test(trimmed);
}

function cleanToolProse(prose: string): string {
	const withoutTrailing = prose.replaceAll(/(?:^|\s)[\]},":`\\][^\n]*?<\/pi_tool>\s*$/gu, "").trim();
	if (!withoutTrailing) return "";
	if (/<\/?pi_tool/iu.test(withoutTrailing)) return "";
	if (/^\s*[\]},]/u.test(withoutTrailing) && leadingJsonDraftCueRe.test(withoutTrailing)) {
		return "";
	}
	return withoutTrailing;
}

function parsePairedBlock(
	text: string,
	openIdx: number,
	closeIdx: number,
	lastCloseIdx: number,
	tools: readonly Tool[],
): BlockOutcome {
	const openEnd = openIdx + PI_TOOL_OPEN.length;
	const end = closeIdx + PI_TOOL_CLOSE.length;
	const rawInner = text.slice(openEnd, closeIdx);
	const parsed = tryParseCall(rawInner, tools);
	if (parsed) return { call: parsed, span: [openIdx, end], nextCursor: end };

	const extracted = extractBalancedJsonObject(text, openEnd);
	if (extracted.json !== undefined && extracted.endIndex !== undefined) {
		const balanced = tryParseCall(extracted.json, tools);
		if (balanced) {
			const consumeFence = Boolean(extracted.hadOpeningFence) || !hasUnmatchedFenceBefore(text, openIdx);
			let consumedEnd = consumeTrailingClose(text, extracted.endIndex, consumeFence);
			if (consumedEnd <= closeIdx && isJsonTailResidue(text.slice(extracted.endIndex, closeIdx))) {
				consumedEnd = consumeTrailingClose(text, end, consumeFence);
			}
			return { call: balanced, span: [openIdx, consumedEnd], nextCursor: consumedEnd };
		}
	}

	const hasLaterOpen = text.includes(PI_TOOL_OPEN, openEnd);
	if (!hasLaterOpen && lastCloseIdx > closeIdx) {
		const extendedInner = text.slice(openEnd, lastCloseIdx);
		const extended = tryParseCall(extendedInner, tools);
		if (extended) {
			const extendedEnd = lastCloseIdx + PI_TOOL_CLOSE.length;
			return { call: extended, span: [openIdx, extendedEnd], nextCursor: extendedEnd };
		}
		return { invalid: true, unclosed: hasUnclosedJson(extendedInner), span: [openIdx, end], nextCursor: end };
	}

	return { invalid: true, unclosed: hasUnclosedJson(rawInner), span: [openIdx, end], nextCursor: end };
}

function parseUnclosedBlock(text: string, openIdx: number, tools: readonly Tool[]): BlockOutcome {
	const openEnd = openIdx + PI_TOOL_OPEN.length;
	const extracted = extractBalancedJsonObject(text, openEnd);
	if (extracted.json !== undefined && extracted.endIndex !== undefined) {
		const consumeFence = Boolean(extracted.hadOpeningFence) || !hasUnmatchedFenceBefore(text, openIdx);
		const consumedEnd = consumeTrailingClose(text, extracted.endIndex, consumeFence);
		const parsed = tryParseCall(extracted.json, tools);
		if (parsed) return { call: parsed, span: [openIdx, consumedEnd], nextCursor: consumedEnd };
		return { invalid: true, span: [openIdx, consumedEnd], nextCursor: consumedEnd };
	}
	return { unclosed: extracted.unclosed, nextCursor: openEnd };
}

export function parseToolCalls(text: string, tools: readonly Tool[]): ParseToolCallsResult {
	const calls: ParsedToolCall[] = [];
	const spans: Array<[number, number]> = [];
	let invalid = 0;
	let unclosedInner = false;
	const lastCloseIdx = text.lastIndexOf(PI_TOOL_CLOSE);

	let cursor = 0;
	while (cursor < text.length) {
		const openIdx = text.indexOf(PI_TOOL_OPEN, cursor);
		if (openIdx === -1) break;
		const openEnd = openIdx + PI_TOOL_OPEN.length;
		const closeIdx = text.indexOf(PI_TOOL_CLOSE, openEnd);
		const nextOpenIdx = text.indexOf(PI_TOOL_OPEN, openEnd);
		const hasPairedClose = closeIdx !== -1 && (nextOpenIdx === -1 || closeIdx < nextOpenIdx);
		const outcome = hasPairedClose
			? parsePairedBlock(text, openIdx, closeIdx, lastCloseIdx, tools)
			: parseUnclosedBlock(text, openIdx, tools);
		if (outcome.call) calls.push(outcome.call);
		if (outcome.invalid) invalid++;
		if (outcome.unclosed) unclosedInner = true;
		if (outcome.span) spans.push(outcome.span);
		cursor = outcome.nextCursor;
	}

	const rawProse = stripSpans(text, spans)
		.replaceAll(/```[^\n]*\n\s*```/gu, "")
		.trim();
	const prose = calls.length > 0 ? cleanToolProse(rawProse) : rawProse;
	const truncated = calls.length === 0 && startsWithToolMarker(text) && unclosedInner;
	return { calls, invalid, prose, truncated };
}

function isLeadingProtocolStutter(text: string, firstClose: number): boolean {
	const before = text.slice(0, firstClose).trim();
	const after = text.slice(firstClose + PI_TOOL_CLOSE.length).trimStart();
	if (before.length === 0) return true;
	if (before.length <= 24 && !/[a-zA-Z\u4e00-\u9fff]{3,}/u.test(before)) return true;
	if (stutterCueRe.test(before) || stutterMetaRe.test(before)) return true;
	if (stutterCueRe.test(after) || stutterMetaRe.test(after.slice(0, 160))) return true;
	const nextClose = text.indexOf(PI_TOOL_CLOSE, firstClose + PI_TOOL_CLOSE.length);
	return nextClose !== -1 && nextClose <= STUTTER_SPAN_LIMIT;
}

export function stripProtocolStutter(text: string): string {
	const firstClose = text.indexOf(PI_TOOL_CLOSE);
	if (firstClose === -1 || firstClose > STUTTER_LEAD_LIMIT) return text;
	if (!isLeadingProtocolStutter(text, firstClose)) return text;

	let pos = firstClose + PI_TOOL_CLOSE.length;
	while (pos < text.length) {
		const nextClose = text.indexOf(PI_TOOL_CLOSE, pos);
		if (nextClose === -1 || nextClose > STUTTER_SPAN_LIMIT || nextClose - pos > STUTTER_LEAD_LIMIT) break;
		pos = nextClose + PI_TOOL_CLOSE.length;
	}

	for (let step = 0; step < 6 && pos < text.length; step++) {
		while (pos < text.length && /\s/u.test(text[pos] ?? "")) pos++;
		const rest = text.slice(pos);
		const clauseMatch = /^[^\n!?]{1,180}(?:[!?]+|\r?\n|$)/u.exec(rest);
		if (!clauseMatch) break;
		const clause = clauseMatch[0].trim();
		if (!clause || /[\u4e00-\u9fff]{4,}/u.test(clause)) break;
		if (!stutterCueRe.test(clause) && !stutterMetaRe.test(clause)) break;
		pos += clauseMatch[0].length;
	}
	return text.slice(pos).trimStart();
}

export function flushLimit(pending: string, sent: number): number {
	if (sent === 0) {
		if (leadingJunkRe.test(pending)) {
			const openIdx = pending.indexOf(PI_TOOL_OPEN);
			if (
				pending.length < STUTTER_JSON_PREFIX_LIMIT ||
				(openIdx !== -1 && openIdx < STUTTER_JSON_PREFIX_LIMIT)
			) {
				return 0;
			}
		}
		const closeIdx = pending.indexOf(PI_TOOL_CLOSE);
		if (closeIdx !== -1 && closeIdx <= STUTTER_LEAD_LIMIT) return 0;
		if (pending.length <= STUTTER_LEAD_LIMIT) {
			for (let len = Math.min(PI_TOOL_CLOSE.length - 1, pending.length); len > 0; len--) {
				if (PI_TOOL_CLOSE.startsWith(pending.slice(-len))) return 0;
			}
		}
	}
	const idx = pending.indexOf(PI_TOOL_OPEN, sent);
	if (idx !== -1) {
		const prefix = pending.slice(sent, idx);
		return sent === 0 && /^\s*`{1,3}[^\n]*\n?$/u.test(prefix) ? sent : idx;
	}
	if (sent === 0 && /^\s*`{1,3}[^\n]*\n?$/u.test(pending)) return 0;
	const tail = pending.slice(sent);
	for (let len = Math.min(PI_TOOL_OPEN.length - 1, tail.length); len > 0; len--) {
		if (PI_TOOL_OPEN.startsWith(tail.slice(-len))) return pending.length - len;
	}
	return pending.length;
}
