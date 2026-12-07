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

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})[ \t]*([^\s`~]*)/u;
const DQL_FROM_TOKEN = /\bFROM\b/iu;
const DQL_CLAUSE_START = /^[ \t]*(?:WHERE|SORT|GROUP\s+BY|FLATTEN|LIMIT)\b/iu;
const DQL_INLINE_CLAUSE = /\b(?:WHERE|SORT|GROUP\s+BY|FLATTEN|LIMIT)\b/iu;
const QUOTED_LITERAL = /"([^"\r\n]+)"/gu;
const JS_QUOTED_PATH = /(["'`])((?:[^"'`\\\r\n]|\\.)+)\1/gu;

function normalizeFolder(raw: string): string {
	return raw.replaceAll("\\", "/").replaceAll(/^\/+|\/+$/gu, "");
}

function matchFenceOpen(line: string): FenceMatch | null {
	const match = FENCE_OPEN.exec(line);
	if (!match?.[1]) return null;
	return {
		char: match[1][0] as "`" | "~",
		length: match[1].length,
		lang: (match[2] ?? "").trim().toLowerCase(),
	};
}

function isFenceClose(line: string, fence: FenceMatch): boolean {
	const pattern = new RegExp(`^[ \\t]*${fence.char}{${fence.length},}[ \\t]*$`, "u");
	return pattern.test(line);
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

function rewriteFromLine(
	notePath: string,
	lineNo: number,
	lineText: string,
	lookup: { exact: Map<string, string[]>; lower: Map<string, string[]> },
	validTargets: ReadonlySet<string>,
	rewrites: DataviewDqlRewrite[],
	manualReviewItems: DataviewManualReviewItem[],
): string {
	return lineText.replaceAll(QUOTED_LITERAL, (full, inner: string) => {
		const norm = normalizeFolder(inner);
		const mapped = lookupTargets(inner, lookup);
		if (!mapped) {
			if (norm && !validTargets.has(norm.toLowerCase())) {
				manualReviewItems.push({
					path: notePath,
					line: lineNo,
					kind: "dql-unresolved",
					snippet: lineText.trim(),
					oldPaths: [inner],
				});
			}
			return full;
		}
		if (mapped.length === 1) {
			const target = mapped[0] ?? inner;
			const replacement = `"${target}"`;
			if (replacement !== full) {
				rewrites.push({
					path: notePath,
					line: lineNo,
					oldPath: inner,
					newTargets: [target],
					replacement,
					kind: "dql-1to1",
					needsReview: false,
				});
			}
			return replacement;
		}
		const replacement = `(${mapped.map((target) => `"${target}"`).join(" OR ")})`;
		rewrites.push({
			path: notePath,
			line: lineNo,
			oldPath: inner,
			newTargets: mapped,
			replacement,
			kind: "dql-1toN",
			needsReview: true,
		});
		manualReviewItems.push({
			path: notePath,
			line: lineNo,
			kind: "dql-1toN",
			snippet: lineText.trim(),
			oldPaths: [inner],
			suggestion: replacement,
		});
		return replacement;
	});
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
		const norm = normalizeFolder(literal);
		if (!norm) continue;
		const hitsMap = lookup.exact.has(norm) || lookup.lower.has(norm.toLowerCase());
		const looksLikeFolderRef =
			/dv\.pages?\s*\(/u.test(lineText) && (literal.includes("/") || /^\d{2}-/u.test(literal));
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
		const fromMatch = DQL_FROM_TOKEN.exec(line);
		if (fromMatch) {
			const splitAt = fromMatch.index + fromMatch[0].length;
			const rest = line.slice(splitAt);
			const nextClause = DQL_INLINE_CLAUSE.exec(rest);
			state.inFromClause = !nextClause;
			const fromPart = nextClause ? rest.slice(0, nextClause.index) : rest;
			const afterPart = nextClause ? rest.slice(nextClause.index) : "";
			const updatedFrom = rewriteFromLine(
				notePath,
				lineNo,
				fromPart,
				lookup,
				validTargets,
				state.rewrites,
				state.manualReviewItems,
			);
			if (updatedFrom !== fromPart) state.changed = true;
			return line.slice(0, splitAt) + updatedFrom + afterPart;
		}
		if (DQL_CLAUSE_START.test(line) || line.trim() === "") state.inFromClause = false;
		if (!state.inFromClause) return line;
		const updated = rewriteFromLine(
			notePath,
			lineNo,
			line,
			lookup,
			validTargets,
			state.rewrites,
			state.manualReviewItems,
		);
		if (updated !== line) state.changed = true;
		return updated;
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
