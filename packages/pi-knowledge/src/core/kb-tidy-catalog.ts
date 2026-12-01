/**
 * The Vault tidy plan (`knowledge-tidy/1`): what one deterministic pass over the
 * Vault would change, file by file, before the user confirms anything.
 *
 * The same Vault bytes and the same selected categories always give the same
 * plan and the same plan ID, so a host that adopts a "tidy plan" candidate can
 * regenerate and stage it on the primary-session side.
 */

export const TIDY_SCHEMA = "knowledge-tidy/1";

export const TIDY_CATEGORIES = ["frontmatter", "encoding", "links", "logseq", "format", "moves"] as const;
export type TidyCategory = (typeof TIDY_CATEGORIES)[number];

/** Formatting and Logseq properties are opt-in; every other category is selected unless the caller narrows the set. */
export const DEFAULT_TIDY_CATEGORIES: readonly TidyCategory[] = TIDY_CATEGORIES.filter(
	(category) => category !== "format" && category !== "logseq",
);

/** The categories a Vault offers: Logseq properties only in a Logseq graph, never over Dataview fields. */
export const availableTidyCategories = (logseq: boolean): TidyCategory[] =>
	TIDY_CATEGORIES.filter((category) => logseq || category !== "logseq");

/** Categories whose output may change note body characters; every other one keeps the body hash. */
export const BODY_CATEGORIES: readonly TidyCategory[] = ["links", "logseq", "format"];

/** A Vault-relative change the user has to make by hand, or a file the pass left alone. */
export interface TidyNotice {
	path: string;
	category: TidyCategory;
	reason: string;
	detail?: string;
	line?: number;
}

/** One file's complete proposed rewrite. `beforeHash` is the sha256 of the current bytes. */
export interface TidyFileChange {
	path: string;
	categories: TidyCategory[];
	beforeHash: string;
	afterHash: string;
	/** Non-null when the current bytes are not UTF-8 (the decoder's name). */
	encoding: string | null;
	after: string;
	diff: string;
}

/** One position-local edit of a text, used for link rewrites that wait for a move. */
export interface TidyEdit {
	start: number;
	end: number;
	text: string;
}

export interface TidyMove {
	from: string;
	to: string;
	reason: "reserved-case" | "project-folder" | "notion-id-name" | "logseq-namespace";
}

/** Link rewrites of one file that only hold once the listed moves happened. */
export interface TidyRelink {
	/** The note's current path; it is applied at its moved path once its own move happened. */
	path: string;
	/** The text the edits apply to: the planned rewrite, or the current text when none. */
	baseHash: string;
	base: string;
	edits: Array<TidyEdit & { moves: number[] }>;
}

export interface TidyPlanSummary {
	schema: typeof TIDY_SCHEMA;
	id: string;
	/** The index revision the plan was computed at. */
	revision: number;
	project: string | null;
	/** The categories this Vault offers; `logseq` only in a Logseq graph. */
	available: TidyCategory[];
	/** The selected categories that apply to this Vault. */
	categories: TidyCategory[];
	/** Files each category changes (a file may count under several categories). */
	counts: Record<TidyCategory, number>;
	files: number;
	moves: number;
	manual: number;
	skipped: number;
}

export interface TidyPlan extends TidyPlanSummary {
	changes: TidyFileChange[];
	moveList: TidyMove[];
	relinks: TidyRelink[];
	manualList: TidyNotice[];
	skippedList: TidyNotice[];
}

export function parseTidyCategories(input: unknown): TidyCategory[] {
	if (input === undefined) return [...DEFAULT_TIDY_CATEGORIES];
	if (!Array.isArray(input) || input.length === 0) throw new Error("Tidy categories must be a nonempty list");
	const known = new Set<string>(TIDY_CATEGORIES);
	for (const value of input)
		if (typeof value !== "string" || !known.has(value)) throw new Error(`Unknown tidy category: ${value}`);
	return TIDY_CATEGORIES.filter((category) => input.includes(category));
}

export function summarize(plan: TidyPlan): TidyPlanSummary {
	const { changes: _c, moveList: _m, relinks: _r, manualList: _n, skippedList: _s, ...summary } = plan;
	return summary;
}

export const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** Where a path lands after the moves, and the moves that put it there. */
export function relocate(path: string, moves: readonly TidyMove[]): { path: string; moves: number[] } {
	const index = moves.findIndex((move) => inside(path, move.from));
	const move = moves[index];
	return move ? { path: move.to + path.slice(move.from.length), moves: [index] } : { path, moves: [] };
}
