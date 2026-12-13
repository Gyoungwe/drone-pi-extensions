import type { KnowledgeBinding } from "../core/config.js";
import { result } from "../core/extension-helpers.js";
import {
	type KnowledgeScopeMode,
	normalizeProjectAliases,
	scopeMode as normalizeScopeMode,
} from "../core/index-search-scope.js";
import type { KnowledgeService } from "../core/service.js";
import type {
	KnowledgeNoteLinksResponse,
	KnowledgeSearchContextObject,
	KnowledgeSearchResponse,
} from "../core/service-types.js";
import type { ToolBudget } from "../core/tool-budget.js";

export interface KnowledgeReadContext {
	cwd: string;
}
export interface KnowledgeReadTurn {
	/** Only the `noteLinks` worker request is used here; the service's generic `request` satisfies it. */
	service: Pick<KnowledgeService, "read" | "search"> & {
		request(op: "noteLinks", args: Record<string, unknown>): Promise<KnowledgeNoteLinksResponse>;
	};
	ticket: Parameters<KnowledgeService["read"]>[0];
	binding: KnowledgeBinding;
	project: string | null;
	scopeMode?: KnowledgeScopeMode;
	projectAliases?: string[];
}
export interface KnowledgeReadParameters {
	path?: string;
	start_line?: number;
	max_chars?: number;
	receipt_id?: string;
}
export interface KnowledgeSearchParameters {
	query: string;
	wiki_only?: boolean;
	limit?: number;
	scope_mode?: "project-only" | "project-first" | "all";
	project_aliases?: string[];
}
type KnowledgeSearchContext = string | KnowledgeSearchContextObject | null | undefined;

const SEARCH_PARAMETERS = {
	type: "object",
	properties: {
		query: { type: "string" },
		wiki_only: { type: "boolean" },
		limit: { type: "integer", minimum: 1, maximum: 12 },
		scope_mode: { type: "string", enum: ["project-only", "project-first", "all"] },
		project_aliases: {
			type: "array",
			maxItems: 32,
			items: { type: "string", minLength: 1 },
		},
	},
	required: ["query"],
};

function slimSearchResult(found: KnowledgeSearchResponse) {
	return {
		...found,
		hits: found.hits.map(({ rank: _rank, fusionScore: _fusionScore, ...hit }) =>
			typeof hit.text === "string" && hit.text.length > 700
				? { ...hit, text: hit.text.slice(0, 700), truncated: true }
				: hit,
		),
	};
}
export interface KnowledgeReadObserver<C extends KnowledgeReadContext, T extends KnowledgeReadTurn> {
	updateFlow?(ctx: C, update: { phase: string; error?: string | null }): void;
	noteRead?(ctx: C, page: Awaited<ReturnType<KnowledgeService["read"]>>): void;
	recordRead?(
		id: string,
		ctx: C,
		turn: T,
		page: Awaited<ReturnType<KnowledgeService["read"]>>,
		input: KnowledgeReadParameters,
	): void | Promise<void>;
	noteSearch?(ctx: C, found: Awaited<ReturnType<KnowledgeService["search"]>>, wikiOnly: boolean): void;
}
export interface KnowledgeReadDependencies<C extends KnowledgeReadContext, T extends KnowledgeReadTurn> {
	ensureTurn(ctx: C, query?: string): Promise<T>;
	toolBudget: Pick<ToolBudget, "consume">;
	observer?: KnowledgeReadObserver<C, T>;
}

/** Tool bodies are shared; adapters supply only their real session-owned services and observers. */
export function createKnowledgePrepareTool<C extends KnowledgeReadContext>({
	prepare,
}: {
	prepare(ctx: C): Promise<unknown>;
}) {
	return {
		name: "research_prepare_knowledge",
		label: "Obsidian · 读取导航与项目背景",
		description:
			"Read the current application Vault navigation before search. Refresh after a Vault/navigation change. Does not rewrite notes.（读取知识库目录导航）",
		parameters: { type: "object", properties: {} },
		execute: async (
			_id: string,
			_params: unknown,
			_signal: AbortSignal | undefined,
			_update: unknown,
			ctx: C,
		) => result(await prepare(ctx)),
	};
}

async function relatedLinks<T extends KnowledgeReadTurn>(
	turn: T,
	page: Awaited<ReturnType<KnowledgeService["read"]>>,
	input: KnowledgeReadParameters,
) {
	if (!page.hash || page.missing || (input.start_line ?? 1) !== 1) return undefined;
	const links = await turn.service.request("noteLinks", {
		path: page.path || input.path,
		project: turn.project,
		...(turn.scopeMode ? { scopeMode: turn.scopeMode } : {}),
		...(turn.projectAliases ? { projectAliases: turn.projectAliases } : {}),
	});
	const slim = (items: any[]) =>
		(items || [])
			.filter((item: any) => item.exists !== false)
			.slice(0, 12)
			.map((item: any) => ({ path: item.path, title: item.title }));
	return { outgoing: slim(links.outgoing), backlinks: slim(links.incoming) };
}

export function createKnowledgeReadTool<C extends KnowledgeReadContext, T extends KnowledgeReadTurn>({
	ensureTurn,
	toolBudget,
	observer,
	restoreEvidence,
}: KnowledgeReadDependencies<C, T> & {
	restoreEvidence?(receiptId: string, ctx: C): Promise<ReturnType<typeof result>>;
}) {
	return {
		name: "knowledge_read",
		label: "Obsidian · 阅读知识库笔记",
		description:
			"Read a bounded Markdown range (with outgoing links and backlinks on first chunk) from the Vault, or pass receipt_id to recover an evicted evidence window once. Does not follow symlinks.（阅读知识库笔记与双链）",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				start_line: { type: "integer", minimum: 1 },
				max_chars: { type: "integer", minimum: 200, maximum: 8000 },
				receipt_id: { type: "string", maxLength: 100 },
			},
		},
		execute: async (
			_id: string,
			p: KnowledgeReadParameters,
			_s: AbortSignal | undefined,
			_u: unknown,
			ctx: C,
		) => {
			const receiptId = typeof p?.receipt_id === "string" ? p.receipt_id.trim() : "";
			if (receiptId && restoreEvidence) return restoreEvidence(receiptId, ctx);
			const targetPath = typeof p?.path === "string" ? p.path.trim() : "";
			if (!targetPath) throw new Error("path or receipt_id is required");
			const readParams = { ...p, path: targetPath };
			const c = await ensureTurn(ctx);
			const blocked = toolBudget.consume(
				"read",
				JSON.stringify([targetPath, p.start_line ?? 1, p.max_chars ?? 5000]),
			);
			if (blocked) return result(blocked);
			try {
				observer?.updateFlow?.(ctx, {
					phase: /(?:^|\/)Wiki\//.test(targetPath) ? "reading-wiki" : "reading-evidence",
				});
				const page = await c.service.read(c.ticket, ctx.cwd, {
					path: targetPath,
					startLine: p.start_line,
					maxChars: p.max_chars,
					...(c.scopeMode ? { scopeMode: c.scopeMode } : {}),
					...(c.projectAliases ? { projectAliases: c.projectAliases } : {}),
				});
				observer?.noteRead?.(ctx, page);
				await observer?.recordRead?.(_id, ctx, c, page, readParams);
				const links = await relatedLinks(c, page, readParams);
				return result({
					...page,
					...(links ? { links } : {}),
					...(page.hash && !page.missing
						? {
								citation: `[[${page.path || targetPath}]]`,
								citationGuidance:
									"Use this exact citation only beside claims supported by the returned text. Reuse this receipt; do not reread via generic read.",
							}
						: {}),
				});
			} catch (error) {
				observer?.updateFlow?.(ctx, {
					phase: "blocked",
					error: String((error as Error).message).slice(0, 400),
				});
				throw error;
			}
		},
	};
}

async function executeKnowledgeSearch<C extends KnowledgeReadContext, T extends KnowledgeReadTurn>(
	dependencies: KnowledgeReadDependencies<C, T> & {
		searchContext?(ctx: C, turn: T): Promise<KnowledgeSearchContext>;
		unconfiguredFallback?(ctx: C, query: string, limit: number): Promise<unknown | null>;
	},
	_id: string,
	p: KnowledgeSearchParameters,
	_s: AbortSignal | undefined,
	_u: unknown,
	ctx: C,
) {
	const { ensureTurn, toolBudget, observer, searchContext, unconfiguredFallback } = dependencies;
	const query = String(p?.query || "")
		.trim()
		.slice(0, 2_000);
	if (!query) throw new Error("query is required");
	const fallbackLimit = Math.max(1, Math.min(12, Number(p?.limit) || 6));
	let c: T;
	try {
		c = await ensureTurn(ctx, query);
	} catch (error) {
		if (unconfiguredFallback && (error as { code?: unknown })?.code === "vault-unavailable") {
			const fallback = await unconfiguredFallback(ctx, query, fallbackLimit);
			if (fallback !== null) return result(fallback);
		}
		throw error;
	}
	const selectedScopeMode = normalizeScopeMode(p.scope_mode);
	const selectedProjectAliases = normalizeProjectAliases(p.project_aliases);
	const blocked = toolBudget.consume("search", query);
	if (blocked) return result(blocked);
	observer?.updateFlow?.(ctx, { phase: "searching", error: null });
	try {
		const found = await c.service.search(c.ticket, ctx.cwd, {
			query,
			wikiOnly: p.wiki_only,
			limit: p.limit,
			scopeMode: selectedScopeMode,
			projectAliases: selectedProjectAliases,
			context: await searchContext?.(ctx, c),
		});
		c.scopeMode = selectedScopeMode;
		c.projectAliases = selectedProjectAliases;
		observer?.noteSearch?.(ctx, found, !!p.wiki_only);
		// 只把定位所需的字段交给模型：片段 ≤700 字，去掉排序内部分数；全文用 knowledge_read 读
		return result(slimSearchResult(found));
	} catch (error) {
		observer?.updateFlow?.(ctx, {
			phase: "blocked",
			error: String((error as Error).message).slice(0, 400),
		});
		throw error;
	}
}

export function createKnowledgeSearchTool<C extends KnowledgeReadContext, T extends KnowledgeReadTurn>({
	ensureTurn,
	toolBudget,
	observer,
	searchContext,
	unconfiguredFallback,
}: KnowledgeReadDependencies<C, T> & {
	searchContext?(ctx: C, turn: T): Promise<KnowledgeSearchContext>;
	unconfiguredFallback?(ctx: C, query: string, limit: number): Promise<unknown | null>;
}) {
	const dependencies = { ensureTurn, toolBudget, observer, searchContext, unconfiguredFallback };
	return {
		name: "knowledge_search",
		label: "Obsidian · 知识库检索",
		description:
			"Search the bound Obsidian knowledge Vault (project-first or shared scope, optional wiki_only filter). Incomplete indexes never mean no knowledge.（搜索知识库笔记）",
		parameters: SEARCH_PARAMETERS,
		execute: (
			_id: string,
			p: KnowledgeSearchParameters,
			signal: AbortSignal | undefined,
			update: unknown,
			ctx: C,
		) => executeKnowledgeSearch(dependencies, _id, p, signal, update, ctx),
	};
}
