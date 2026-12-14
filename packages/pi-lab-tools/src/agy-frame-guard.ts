import type { ParsedToolCall, ParseToolCallsResult } from "./agy-tool-parse.js";

const validEscapeChars = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
const hex4Re = /^[0-9a-fA-F]{4}$/u;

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

export function hasUnclosedJson(raw: string): boolean {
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

function canonicalizeValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeValue);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			sorted[key] = canonicalizeValue(record[key]);
		}
		return sorted;
	}
	return value;
}

export function canonicalArgsJson(args: Record<string, unknown>): string {
	return JSON.stringify(canonicalizeValue(args));
}

export function toolCallFingerprint(call: ParsedToolCall): string {
	return `${call.name}\0${canonicalArgsJson(call.arguments)}`;
}

export interface ValidatedToolFrame {
	calls: ParsedToolCall[];
	deduplicatedCount: number;
}

/**
 * Deduplicates identical (name, canonicalSortedArgsJson) calls within a single assistant frame
 * when the frame contains protocol self-correction stutter, stray closing tags, or invalid/undeclared residue.
 * Distinct-argument parallel calls and single no-arg calls are always preserved; never deduplicates across turns.
 */
export function dedupeFrameToolCalls(
	calls: readonly ParsedToolCall[],
	hasStutterOrResidue: boolean,
): ValidatedToolFrame {
	if (calls.length <= 1 || !hasStutterOrResidue) {
		return { calls: [...calls], deduplicatedCount: 0 };
	}
	const seen = new Set<string>();
	const deduped: ParsedToolCall[] = [];
	let deduplicatedCount = 0;
	for (const call of calls) {
		const fp = toolCallFingerprint(call);
		if (seen.has(fp)) {
			deduplicatedCount++;
			continue;
		}
		seen.add(fp);
		deduped.push(call);
	}
	return { calls: deduped, deduplicatedCount };
}

/**
 * Pre-commit validation executed before emitToolCalls.
 * Rejects truncated frames (even if an earlier block parsed) and frames with only undeclared/invalid calls.
 */
export function validateToolFrame(parsed: ParseToolCallsResult, rawText: string): ValidatedToolFrame {
	if (parsed.truncated) {
		throw Error(`truncated_pi_tool: ${rawText.slice(0, 120)}`);
	}
	const hasStutterOrResidue =
		parsed.hasProtocolStutter || parsed.invalid > 0 || parsed.undeclaredTools.length > 0;
	const deduped = dedupeFrameToolCalls(parsed.calls, hasStutterOrResidue);
	if (deduped.calls.length > 0) {
		return deduped;
	}
	if (parsed.undeclaredTools.length > 0) {
		const names = [...new Set(parsed.undeclaredTools)].slice(0, 5).join(", ");
		throw Error(`invalid_pi_tool: undeclared tool(s): ${names}`);
	}
	if (parsed.invalid > 0 && !parsed.prose) {
		throw Error(`invalid_pi_tool: ${rawText.slice(0, 120)}`);
	}
	return deduped;
}
