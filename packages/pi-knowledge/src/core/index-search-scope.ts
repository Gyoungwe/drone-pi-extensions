import { noteScope, snippet } from "./files.js";

export type KnowledgeScopeMode = "project-only" | "project-first" | "all";

export interface SearchScopeQuery {
	where: string;
	values: string[];
	shared: boolean;
}

export function scopeMode(value: unknown): KnowledgeScopeMode | undefined {
	return value === "project-only" || value === "project-first" || value === "all" ? value : undefined;
}

export function projectScopes(project: string | null | undefined, aliases: unknown): string[] {
	const values = [project, ...(Array.isArray(aliases) ? aliases : [])];
	return [...new Set(values.map(aliasScope).filter((value): value is string => value !== null))];
}

function aliasScope(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	const match = /^Projects\/([^/]+)(?:\/.*)?$/.exec(trimmed);
	const id = match?.[1] ?? trimmed;
	return id && id !== "shared" && !id.includes("/") ? id : null;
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
	return searchScopeQueries(scopeMode(args.scopeMode), args.project, args.projectAliases);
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

export function annotateSearchHit<T extends { path: string; rank?: number; lexicalScore?: number }>(hit: T) {
	const matchedScope = noteScope(hit.path);
	const shared = matchedScope === "shared";
	return {
		...hit,
		scope: shared ? "shared" : "project",
		matchedScope,
		...(!shared ? { projectId: matchedScope } : {}),
		lexicalScore: typeof hit.lexicalScore === "number" ? hit.lexicalScore : (hit.rank ?? 0),
	};
}

export function scopeAllows(
	path: string,
	mode: KnowledgeScopeMode | undefined,
	project: string | null | undefined,
	aliases: unknown,
): boolean {
	const matchedScope = noteScope(path);
	if (mode === "all") return true;
	const allowed = projectScopes(project, aliases);
	if (mode === "project-only") return allowed.includes(matchedScope);
	return matchedScope === "shared" || allowed.includes(matchedScope);
}

export function requestAllowsPath(
	path: string,
	args: { scopeMode?: unknown; project?: string | null; projectAliases?: unknown },
): boolean {
	return scopeAllows(path, scopeMode(args.scopeMode), args.project, args.projectAliases);
}

export function makeSearchHit<
	Candidate extends { path: string; title: string; kind: string; rank: number },
	Current extends { hash: string; body: string },
>(candidate: Candidate, current: Current, query: string, terms: readonly string[]) {
	const startLine = searchSnippetStartLine(current.body, query, terms);
	const part = snippet(current.body, { startLine, maxChars: 1600 });
	return annotateSearchHit({
		path: candidate.path,
		title: candidate.title,
		hash: current.hash,
		kind: candidate.kind,
		rank: candidate.rank,
		lexicalScore: candidate.rank,
		...part,
	});
}

export function prioritizeSearchHits<Hit extends { path: string; rank?: number; lexicalScore?: number }>(
	hits: readonly Hit[],
	mode: KnowledgeScopeMode | undefined,
	project: string | null | undefined,
	aliases: unknown,
	limit: number,
) {
	const allowed = hits.filter((hit) => scopeAllows(hit.path, mode, project, aliases));
	if (mode === "project-first")
		allowed.sort((left, right) => {
			const leftShared = noteScope(left.path) === "shared";
			const rightShared = noteScope(right.path) === "shared";
			return Number(leftShared) - Number(rightShared);
		});
	return allowed.slice(0, limit).map(annotateSearchHit);
}

export function searchSnippetStartLine(body: string, query: string, terms: readonly string[]): number {
	const lower = body.normalize("NFKC").toLowerCase();
	const needle = query.normalize("NFKC").toLowerCase();
	const at = lower.indexOf(needle);
	const matchAt = at >= 0 ? at : (terms.map((term) => lower.indexOf(term)).find((index) => index >= 0) ?? 0);
	return Math.max(1, body.slice(0, matchAt).split("\n").length - 2);
}
