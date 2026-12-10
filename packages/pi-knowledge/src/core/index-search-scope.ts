import { canRead, noteScope, snippet } from "./files.js";
import { isProjectSlug } from "./project-identity.js";
import { tokenizeKnowledgeText } from "./search-policy.js";

export type KnowledgeScopeMode = "project-only" | "project-first" | "all";
export const MAX_PROJECT_ALIASES = 32;

export interface SearchScopeQuery {
	where: string;
	values: string[];
	shared: boolean;
}

export function scopeMode(value: unknown): KnowledgeScopeMode | undefined {
	if (value === undefined) return undefined;
	if (value === "project-only" || value === "project-first" || value === "all") return value;
	throw new TypeError("Invalid knowledge scope mode");
}

export function projectScopes(project: string | null | undefined, aliases: unknown): string[] {
	if (project !== undefined && project !== null && !isProjectSlug(project))
		throw new TypeError("Invalid current project scope");
	return [...new Set([...(project ? [project] : []), ...(normalizeProjectAliases(aliases) ?? [])])];
}

export function normalizeProjectAliases(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > MAX_PROJECT_ALIASES)
		throw new TypeError(`Invalid project aliases: expected at most ${MAX_PROJECT_ALIASES} entries`);
	return [...new Set(Array.from(value, aliasScope))];
}

function aliasScope(value: unknown): string {
	if (typeof value !== "string" || !value.trim()) throw new TypeError("Invalid project alias");
	const trimmed = value.trim();
	const path = /^Projects\/([^/]+)$/.exec(trimmed);
	const id = path?.[1] ?? trimmed;
	if (!isProjectSlug(id)) throw new TypeError("Invalid project alias");
	return id;
}

function inPredicate(scopes: readonly string[], column: string): SearchScopeQuery {
	const bounded = scopes.length ? [...scopes] : [""];
	return { where: `${column} IN (${bounded.map(() => "?").join(",")})`, values: bounded, shared: false };
}

export function searchScopeQueries(
	mode: KnowledgeScopeMode | undefined,
	project: string | null | undefined,
	aliases: unknown,
): SearchScopeQuery[] {
	const projects = projectScopes(project, aliases);
	if (mode === "all") return [{ where: "1=1", values: [], shared: false }];
	if (mode === "project-only") return [inPredicate(projects, "n.scope")];
	if (mode === "project-first")
		return [
			...(projects.length ? [inPredicate(projects, "n.scope")] : []),
			{ where: "n.scope='shared'", values: [], shared: true },
		];
	return [
		{
			where: projects.length
				? `(n.scope='shared' OR n.scope IN (${projects.map(() => "?").join(",")}))`
				: "n.scope='shared'",
			values: projects,
			shared: true,
		},
	];
}

export function searchQueries(args: {
	scopeMode?: unknown;
	project?: string | null;
	projectAliases?: unknown;
}) {
	return searchScopeQueries(
		scopeMode(args.scopeMode),
		args.project,
		normalizeProjectAliases(args.projectAliases),
	);
}

export function semanticScopePredicate(
	mode: KnowledgeScopeMode | undefined,
	project: string | null | undefined,
	aliases: unknown,
): SearchScopeQuery {
	const queries = searchScopeQueries(mode, project, aliases);
	if (queries.some((query) => query.where === "1=1")) return { where: "1=1", values: [], shared: false };
	const scopes = queries.flatMap((query) => query.values);
	const includesShared = queries.some((query) => query.shared);
	const bounded = [...new Set([...scopes, ...(includesShared ? ["shared"] : [])])];
	return inPredicate(bounded, "notes.scope");
}

export function annotateSearchHit<T extends { path: string; rank?: number; lexicalScore?: number }>(
	hit: T,
	project?: string | null,
) {
	const projectId = noteScope(hit.path);
	const shared = projectId === "shared";
	const matchedScope = shared ? "shared" : projectId === project ? "project" : "other-project";
	const lexicalScore =
		typeof hit.lexicalScore === "number" && Number.isFinite(hit.lexicalScore)
			? hit.lexicalScore
			: typeof hit.rank === "number" && Number.isFinite(hit.rank)
				? hit.rank
				: undefined;
	return {
		...hit,
		scope: shared ? "shared" : "project",
		matchedScope,
		projectId: shared ? undefined : projectId,
		lexicalScore,
	};
}

export function scopeAllows(
	path: string,
	mode: KnowledgeScopeMode | undefined,
	project: string | null | undefined,
	aliases: unknown,
): boolean {
	const matchedScope = noteScope(path);
	const allowed = projectScopes(project, aliases);
	if (mode === "all") return true;
	if (mode === "project-only") return allowed.includes(matchedScope);
	return matchedScope === "shared" || allowed.includes(matchedScope);
}

export function requestAllowsPath(
	path: string,
	args: { scopeMode?: unknown; project?: string | null; projectAliases?: unknown },
): boolean {
	return scopeAllows(path, scopeMode(args.scopeMode), args.project, args.projectAliases);
}

export function filterScopedItems<Item extends { path: string }>(
	items: readonly Item[],
	args?: { scopeMode?: unknown; project?: string | null; projectAliases?: unknown },
) {
	return args ? items.filter((item) => requestAllowsPath(item.path, args)) : [...items];
}

export function scopeAllowsRead(
	path: string,
	args: { scopeMode?: unknown; project?: string | null; projectAliases?: unknown },
	legacyWholeVault = false,
): boolean {
	if (args.scopeMode !== undefined || args.projectAliases !== undefined) return requestAllowsPath(path, args);
	if (legacyWholeVault && args.project === undefined) return true;
	return canRead(path, args.project ?? null);
}

export function assertScopeAllowsRead(
	path: string,
	args: { scopeMode?: unknown; project?: string | null; projectAliases?: unknown },
) {
	if (!scopeAllowsRead(path, args)) throw new Error("Note is outside shared/current-project scope");
}

export function makeSearchHit<
	Candidate extends { path: string; title: string; kind: string; rank: number },
	Current extends { hash: string; body: string },
>(candidate: Candidate, current: Current, args: { query: string; project?: string | null }) {
	const startLine = searchSnippetStartLine(current.body, args.query, tokenizeKnowledgeText(args.query));
	const part = snippet(current.body, { startLine, maxChars: 1600 });
	return annotateSearchHit(
		{
			path: candidate.path,
			title: candidate.title,
			hash: current.hash,
			kind: candidate.kind,
			rank: candidate.rank,
			lexicalScore: candidate.rank,
			...part,
		},
		args.project,
	);
}

export function prioritizeSearchHits<Hit extends { path: string; rank?: number; lexicalScore?: number }>(
	hits: readonly Hit[],
	mode: KnowledgeScopeMode | undefined,
	project: string | null | undefined,
	aliases: unknown,
	limit: number,
	preserve: readonly Hit[] = [],
) {
	const paths = new Set(hits.map((hit) => hit.path));
	const candidates = [...hits, ...preserve.filter((hit) => !paths.has(hit.path))];
	const allowed = candidates.filter((hit) => scopeAllows(hit.path, mode, project, aliases));
	if (mode === "project-first")
		allowed.sort((left, right) => {
			const leftShared = noteScope(left.path) === "shared";
			const rightShared = noteScope(right.path) === "shared";
			return Number(leftShared) - Number(rightShared);
		});
	return allowed.slice(0, limit).map((hit) => annotateSearchHit(hit, project));
}

export function prioritizeGraphHits<Hit extends { path: string; rank?: number; lexicalScore?: number }>(
	expanded: readonly Hit[],
	direct: readonly Hit[],
	args: {
		scopeMode: KnowledgeScopeMode | undefined;
		project: string | null | undefined;
		projectAliases: unknown;
		limit: number;
	},
) {
	return args.scopeMode === "project-first"
		? prioritizeSearchHits(expanded, args.scopeMode, args.project, args.projectAliases, args.limit, direct)
		: [...expanded];
}

export function searchSnippetStartLine(body: string, query: string, terms: readonly string[]): number {
	const lower = body.normalize("NFKC").toLowerCase();
	const needle = query.normalize("NFKC").toLowerCase();
	const at = lower.indexOf(needle);
	const matchAt = at >= 0 ? at : (terms.map((term) => lower.indexOf(term)).find((index) => index >= 0) ?? 0);
	return Math.max(1, body.slice(0, matchAt).split("\n").length - 2);
}
