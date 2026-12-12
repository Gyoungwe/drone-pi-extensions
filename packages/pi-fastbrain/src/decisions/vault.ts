import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	extractBindingRevision,
	hasBoundVault,
	type KnowledgeReader,
	MAX_VAULT_CANDIDATES,
	normalizeVaultCandidates,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type Scope,
} from "./vault-candidates.js";

function safeDirectory(path: string | undefined): string | undefined {
	if (!path || !isAbsolute(path) || path.split(/[\\/]/u).includes("..")) return undefined;
	try {
		const real = realpathSync(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

function isWithin(root: string, path: string): boolean {
	try {
		const rel = relative(root, realpathSync(resolve(path)));
		return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
	} catch {
		return false;
	}
}

const VAULT_PROJECT_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isVaultProjectRelativePath(path: string | undefined, projectId: string): boolean {
	if (!path || isAbsolute(path) || path.includes("\\") || path.split("/").includes("..")) return false;
	return path.startsWith(`Projects/${projectId}/`);
}

function belongsToProject(item: RecallCandidateItem, roots: readonly string[]): boolean {
	if (item.scope !== "project") return false;
	if (item.matchedScope !== undefined && item.matchedScope !== "project") return false;
	const { projectPath, path } = item;
	if (
		projectPath !== undefined &&
		(!isAbsolute(projectPath) || !roots.some((r) => isWithin(r, projectPath)))
	) {
		return false;
	}
	if (item.matchedScope === "project" && item.projectId && VAULT_PROJECT_SLUG.test(item.projectId)) {
		if (path === undefined) return true;
		return isAbsolute(path)
			? roots.some((root) => isWithin(root, path))
			: isVaultProjectRelativePath(path, item.projectId);
	}
	const absolutePaths = [projectPath, path].filter(
		(value): value is string => typeof value === "string" && isAbsolute(value),
	);
	return (
		absolutePaths.length > 0 && absolutePaths.every((entry) => roots.some((root) => isWithin(root, entry)))
	);
}

function projectCandidate(item: RecallCandidateItem): RecallCandidateItem {
	return {
		id: item.id,
		...(item.title ? { title: item.title } : {}),
		...(item.path ? { path: item.path } : {}),
		summary: item.summary,
		source: "vault",
		projectScoped: true,
	};
}

function sharedCandidate(item: RecallCandidateItem): RecallCandidateItem {
	return {
		id: item.id,
		...(item.title ? { title: item.title } : {}),
		...(item.path ? { path: item.path } : {}),
		summary: item.summary,
		source: "vault",
	};
}

function dedupe(items: readonly RecallCandidateItem[]): RecallCandidateItem[] {
	const seen = new Set<string>();
	return items.filter((item) => {
		if (seen.has(item.id)) return false;
		seen.add(item.id);
		return true;
	});
}

function requestsSharedKnowledge(query: string): boolean {
	return /(?:跨项目|其他项目|所有项目|通用知识|全局知识|shared|global|across projects|general knowledge)/iu.test(
		query,
	);
}

async function searchProjectRoot(
	knowledge: Pick<KnowledgeReader, "query">,
	query: string,
	limit: number,
	root: string,
	projectRoots: readonly string[],
	isExpired: () => boolean,
): Promise<{ bound: boolean; items: RecallCandidateItem[] }> {
	const binding = await knowledge.query("binding", {}, root);
	if (isExpired() || !hasBoundVault(binding)) return { bound: false, items: [] };
	const revision = extractBindingRevision(binding);
	const result = await knowledge.query(
		"search",
		{
			query,
			limit,
			scopeMode: "project-only",
			...(revision !== undefined ? { revision } : {}),
		},
		root,
	);
	const items = normalizeVaultCandidates(result, limit)
		.filter((item) => belongsToProject(item, projectRoots))
		.map(projectCandidate);
	return { bound: true, items };
}

/** Project-first Vault recall; aliases are read from trusted project metadata and shared is explicit only. */
export async function collectProjectVaultCandidates(
	knowledge: Pick<KnowledgeReader, "query">,
	cwd: string,
	request: RecallCandidatesRequest,
	deps: Pick<Scope, "projectTrusted" | "projectAliases">,
	isExpired: () => boolean,
): Promise<void> {
	const query = request.query.trim();
	if (request.projectTrusted !== true || deps.projectTrusted !== true) return;
	const currentRoot = safeDirectory(cwd);
	if (!currentRoot) return;
	const aliases = (await deps.projectAliases?.(currentRoot, true)) ?? [];
	const roots = [
		...new Set([currentRoot, ...aliases.map(safeDirectory).filter((path): path is string => Boolean(path))]),
	];
	const rawLimit =
		typeof request.limit === "number" && Number.isFinite(request.limit)
			? request.limit
			: MAX_VAULT_CANDIDATES;
	const limit = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, Math.floor(rawLimit)));
	const searches = await Promise.all(
		roots.map((root) =>
			request.needVault && query
				? searchProjectRoot(knowledge, query, limit, root, roots, isExpired)
				: knowledge.query("binding", {}, root).then((binding) => ({
						bound: hasBoundVault(binding),
						items: [],
					})),
		),
	);
	if (isExpired()) return;
	const hasVault = searches.some((search) => search.bound);
	request.setHasVault?.(hasVault);
	const projectItems = dedupe(searches.flatMap((search) => search.items)).slice(0, limit);
	request.setKnowledgeCount?.(projectItems.length);
	if (projectItems.length || !hasVault || !request.needVault || !query || !requestsSharedKnowledge(query)) {
		if (projectItems.length) request.add(projectItems);
		return;
	}
	const binding = await knowledge.query("binding", {}, currentRoot);
	const revision = extractBindingRevision(binding);
	const sharedResult = await knowledge.query(
		"search",
		{ query, limit, scopeMode: "project-first", ...(revision !== undefined ? { revision } : {}) },
		currentRoot,
	);
	if (isExpired()) return;
	const sharedItems = dedupe(
		normalizeVaultCandidates(sharedResult, limit)
			.filter(
				(item) =>
					item.scope === "shared" && (item.matchedScope === undefined || item.matchedScope === "shared"),
			)
			.map(sharedCandidate),
	).slice(0, limit);
	request.setKnowledgeCount?.(sharedItems.length);
	if (sharedItems.length) request.add(sharedItems);
}
