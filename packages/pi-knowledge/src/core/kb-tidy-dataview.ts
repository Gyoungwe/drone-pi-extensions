export type DataviewRewriteKind = "dql-1to1" | "dql-1toN";

export interface DataviewDqlRewrite {
	path: string;
	line: number;
	oldPath: string;
	newTargets: string[];
	replacement: string;
	kind: DataviewRewriteKind;
	needsReview: boolean;
}

export interface DataviewManualReviewItem {
	path: string;
	line: number;
	kind: "dataviewjs" | "dql-1toN" | "dql-unresolved";
	snippet: string;
	oldPaths: string[];
	suggestion?: string;
}

export interface DataviewRewriteResult {
	path: string;
	text: string;
	changed: boolean;
	dqlBlocks: number;
	dataviewJsBlocks: number;
	rewrites: DataviewDqlRewrite[];
	manualReviewItems: DataviewManualReviewItem[];
}

interface FenceMatch {
	char: "`" | "~";
	length: number;
	lang: string;
}

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})[ \t]*([^\s`~]*)(.*)$/u;
const DQL_FROM_TOKEN = /(?<![\w-])FROM(?![\w-])/iu;
const DQL_CLAUSE_START = /^[ \t]*(?:WHERE|SORT|GROUP\s+BY|FLATTEN|LIMIT)\b/iu;
const DQL_INLINE_CLAUSE = /(?<![\w-])(?:WHERE|SORT|GROUP\s+BY|FLATTEN|LIMIT)(?![\w-])/iu;
const QUOTED_LITERAL = /"((?:[^"\\\r\n]|\\.)+)"/gu;
const JS_QUOTED_PATH = /(["'`])((?:[^"'`\\\r\n]|\\.)+)\1/gu;

function normalizeFolder(raw: string): string {
	return raw.replaceAll("\\", "/").replaceAll(/^\/+|\/+$/gu, "");
}

function unescapeDqlQuoted(raw: string): string {
	return raw.replaceAll(/\\(["\\])/gu, "$1");
}

function matchFenceOpen(line: string): FenceMatch | null {
	const match = FENCE_OPEN.exec(line);
	if (!match?.[1]) return null;
	const char = match[1][0] as "`" | "~";
	const rest = (match[2] ?? "") + (match[3] ?? "");
	// CommonMark: backtick fence info strings cannot contain backticks (prevents matching inline ```code```).
	if (char === "`" && rest.includes("`")) return null;
	return { char, length: match[1].length, lang: (match[2] ?? "").trim().toLowerCase() };
}

function isFenceClose(line: string, fence: FenceMatch): boolean {
	const pattern = new RegExp(`^[ \\t]*${fence.char}{${fence.length},}[ \\t]*$`, "u");
	return pattern.test(line);
}

/** Finds the first match of `pattern` occurring strictly outside double-quoted string literals. */
function findOutsideQuotes(text: string, pattern: RegExp): { index: number; length: number } | null {
	let inQuote = false;
	let segStart = 0;
	for (let i = 0; i <= text.length; i++) {
		const ch = i < text.length ? text[i] : '"';
		if (inQuote) {
			if (ch === "\\" && i + 1 < text.length) {
				i++;
			} else if (ch === '"') {
				inQuote = false;
				segStart = i + 1;
			}
			continue;
		}
		if (ch === '"' || i === text.length) {
			const segment = text.slice(segStart, i);
			const match = pattern.exec(segment);
			if (match) return { index: segStart + match.index, length: match[0].length };
			inQuote = true;
		}
	}
	return null;
}

function buildLookup(
	dirMap: ReadonlyMap<string, readonly string[]>,
	fileMap?: ReadonlyMap<string, string>,
): { exact: Map<string, string[]>; lower: Map<string, string[]> } {
	const exact = new Map<string, string[]>();
	const lower = new Map<string, string[]>();
	const put = (key: string, targets: readonly string[]) => {
		const norm = normalizeFolder(key);
		if (!norm || targets.length === 0) return;
		const unique = [...new Set(targets.map(normalizeFolder).filter(Boolean))].sort();
		if (unique.length === 0) return;
		exact.set(norm, unique);
		lower.set(norm.toLowerCase(), unique);
	};
	for (const [from, targets] of dirMap) put(from, targets);
	if (fileMap) {
		for (const [from, to] of fileMap) {
			put(from, [to]);
			if (from.endsWith(".md")) put(from.slice(0, -3), [to.replace(/\.md$/u, "")]);
		}
	}
	return { exact, lower };
}

function lookupTargets(
	rawLiteral: string,
	lookup: { exact: Map<string, string[]>; lower: Map<string, string[]> },
): string[] | null {
	const norm = normalizeFolder(rawLiteral);
	if (!norm) return null;
	return lookup.exact.get(norm) ?? lookup.lower.get(norm.toLowerCase()) ?? null;
}

interface RewriteLineContext {
	notePath: string;
	lineNo: number;
	lookup: { exact: Map<string, string[]>; lower: Map<string, string[]> };
	validTargets: ReadonlySet<string>;
	state: DataviewScanState;
}

function rewriteFromLiteral(
	ctx: RewriteLineContext,
	full: string,
	rawInner: string,
	lineText: string,
): string {
	const inner = unescapeDqlQuoted(rawInner);
	const norm = normalizeFolder(inner);
	const mapped = lookupTargets(inner, ctx.lookup);
	if (!mapped) {
		if (norm && !ctx.validTargets.has(norm.toLowerCase())) {
			ctx.state.manualReviewItems.push({
				path: ctx.notePath,
				line: ctx.lineNo,
				kind: "dql-unresolved",
				snippet: lineText.trim(),
				oldPaths: [inner],
			});
		}
		return full;
	}
	if (mapped.length === 1) {
		const target = mapped[0] ?? inner;
		const replacement = JSON.stringify(target);
		if (replacement !== full) {
			ctx.state.rewrites.push({
				path: ctx.notePath,
				line: ctx.lineNo,
				oldPath: inner,
				newTargets: [target],
				replacement,
				kind: "dql-1to1",
				needsReview: false,
			});
		}
		return replacement;
	}
	const replacement = `(${mapped.map((target) => JSON.stringify(target)).join(" OR ")})`;
	ctx.state.rewrites.push({
		path: ctx.notePath,
		line: ctx.lineNo,
		oldPath: inner,
		newTargets: mapped,
		replacement,
		kind: "dql-1toN",
		needsReview: true,
	});
	ctx.state.manualReviewItems.push({
		path: ctx.notePath,
		line: ctx.lineNo,
		kind: "dql-1toN",
		snippet: lineText.trim(),
		oldPaths: [inner],
		suggestion: replacement,
	});
	return replacement;
}

function rewriteFromSegment(ctx: RewriteLineContext, segment: string, fullLine: string): string {
	const nextClause = findOutsideQuotes(segment, DQL_INLINE_CLAUSE);
	ctx.state.inFromClause = !nextClause;
	const fromPart = nextClause ? segment.slice(0, nextClause.index) : segment;
	const afterPart = nextClause ? segment.slice(nextClause.index) : "";
	const updatedFrom = fromPart.replaceAll(QUOTED_LITERAL, (full, rawInner: string) =>
		rewriteFromLiteral(ctx, full, rawInner, fullLine),
	);
	if (updatedFrom !== fromPart) ctx.state.changed = true;
	return updatedFrom + afterPart;
}

function inspectDataviewJsLine(
	notePath: string,
	lineNo: number,
	lineText: string,
	lookup: { exact: Map<string, string[]>; lower: Map<string, string[]> },
	manualReviewItems: DataviewManualReviewItem[],
): void {
	const oldPaths: string[] = [];
	for (const match of lineText.matchAll(JS_QUOTED_PATH)) {
		const literal = match[2] ?? "";
		const unquoted = unescapeDqlQuoted(literal).replaceAll(/^["']|["']$/gu, "");
		const norm = normalizeFolder(unquoted);
		if (!norm) continue;
		const hitsMap = lookup.exact.has(norm) || lookup.lower.has(norm.toLowerCase());
		const looksLikeFolderRef =
			/dv\.pages?\s*\(/u.test(lineText) && (unquoted.includes("/") || /^\d{2}-/u.test(unquoted));
		if (hitsMap || looksLikeFolderRef) oldPaths.push(literal);
	}
	if (oldPaths.length > 0) {
		manualReviewItems.push({
			path: notePath,
			line: lineNo,
			kind: "dataviewjs",
			snippet: lineText.trim(),
			oldPaths: [...new Set(oldPaths)],
		});
	}
}

interface DataviewScanState {
	activeFence: FenceMatch | null;
	inFromClause: boolean;
	dqlBlocks: number;
	dataviewJsBlocks: number;
	changed: boolean;
	rewrites: DataviewDqlRewrite[];
	manualReviewItems: DataviewManualReviewItem[];
}

function processDataviewLine(
	notePath: string,
	lineNo: number,
	line: string,
	state: DataviewScanState,
	lookup: { exact: Map<string, string[]>; lower: Map<string, string[]> },
	validTargets: ReadonlySet<string>,
): string {
	if (!state.activeFence) {
		const open = matchFenceOpen(line);
		if (open) {
			state.activeFence = open;
			state.inFromClause = false;
			if (open.lang === "dataview") state.dqlBlocks++;
			else if (open.lang === "dataviewjs") state.dataviewJsBlocks++;
		}
		return line;
	}
	if (isFenceClose(line, state.activeFence)) {
		state.activeFence = null;
		state.inFromClause = false;
		return line;
	}
	if (state.activeFence.lang === "dataview") {
		if (DQL_CLAUSE_START.test(line) || line.trim() === "") {
			state.inFromClause = false;
			return line;
		}
		const ctx: RewriteLineContext = { notePath, lineNo, lookup, validTargets, state };
		const fromMatch = findOutsideQuotes(line, DQL_FROM_TOKEN);
		if (fromMatch) {
			const splitAt = fromMatch.index + fromMatch.length;
			return line.slice(0, splitAt) + rewriteFromSegment(ctx, line.slice(splitAt), line);
		}
		if (!state.inFromClause) return line;
		return rewriteFromSegment(ctx, line, line);
	}
	if (state.activeFence.lang === "dataviewjs")
		inspectDataviewJsLine(notePath, lineNo, line, lookup, state.manualReviewItems);
	return line;
}

/**
 * Two-layer Dataview handler:
 * 1. Standard ```dataview DQL: rewrites quoted path literals inside `FROM` clauses only
 *    (1-to-1 direct replacement; 1-to-N split rewritten to `("A" OR "B")` + `needsReview`).
 * 2. ```dataviewjs: NEVER mutates JS code; reports exact file, line, snippet, and old paths
 *    in `manualReviewItems`.
 */
export function rewriteDataviewBlocks(
	notePath: string,
	text: string,
	dirMap: ReadonlyMap<string, readonly string[]>,
	fileMap?: ReadonlyMap<string, string>,
): DataviewRewriteResult {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/u);
	const lookup = buildLookup(dirMap, fileMap);
	const validTargets = new Set<string>();
	for (const targets of lookup.exact.values()) {
		for (const target of targets) validTargets.add(target.toLowerCase());
	}
	const state: DataviewScanState = {
		activeFence: null,
		inFromClause: false,
		dqlBlocks: 0,
		dataviewJsBlocks: 0,
		changed: false,
		rewrites: [],
		manualReviewItems: [],
	};
	const outLines = lines.map((line, index) =>
		processDataviewLine(notePath, index + 1, line, state, lookup, validTargets),
	);
	return {
		path: notePath,
		text: state.changed ? outLines.join(eol) : text,
		changed: state.changed,
		dqlBlocks: state.dqlBlocks,
		dataviewJsBlocks: state.dataviewJsBlocks,
		rewrites: state.rewrites,
		manualReviewItems: state.manualReviewItems,
	};
}
