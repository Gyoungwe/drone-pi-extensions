import type { Tool } from "@earendil-works/pi-ai";

export const PI_TOOL_OPEN = "<pi_tool>";
const PI_TOOL_CLOSE = "</pi_tool>";
const toolBlockRe = /<pi_tool>([\s\S]*?)<\/pi_tool>/gu;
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

export function parseToolCalls(text: string, tools: readonly Tool[]): ParseToolCallsResult {
	const calls: ParsedToolCall[] = [];
	const spans: Array<[number, number]> = [];
	let invalid = 0;
	let unclosedInner = false;
	const lastCloseIdx = text.lastIndexOf(PI_TOOL_CLOSE);

	for (const match of text.matchAll(toolBlockRe)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		const rawInner = match[1] ?? "";
		const parsed = tryParseCall(rawInner, tools);
		if (parsed) {
			calls.push(parsed);
			spans.push([start, end]);
			continue;
		}
		const hasLaterOpen = text.indexOf(PI_TOOL_OPEN, start + PI_TOOL_OPEN.length) !== -1;
		const closeStart = end - PI_TOOL_CLOSE.length;
		if (!hasLaterOpen && lastCloseIdx > closeStart) {
			const extendedInner = text.slice(start + PI_TOOL_OPEN.length, lastCloseIdx);
			const extended = tryParseCall(extendedInner, tools);
			if (extended) {
				calls.push(extended);
				spans.push([start, lastCloseIdx + PI_TOOL_CLOSE.length]);
				break;
			}
			if (hasUnclosedJson(extendedInner)) unclosedInner = true;
		} else if (hasUnclosedJson(rawInner)) {
			unclosedInner = true;
		}
		invalid++;
		spans.push([start, end]);
	}

	const prose = stripSpans(text, spans)
		.replaceAll(/```[^\n]*\n\s*```/gu, "")
		.trim();
	const truncated =
		calls.length === 0 && startsWithToolMarker(text) && (lastCloseIdx === -1 || unclosedInner);
	return { calls, invalid, prose, truncated };
}
