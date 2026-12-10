import { expandWithGraph, GRAPH_RETRIEVAL_DEFAULTS } from "./graph-retrieval.js";
import {
	scopeMode as normalizeScopeMode,
	prioritizeGraphHits,
	prioritizeSearchHits,
} from "./index-search-scope.js";
import { embedTexts } from "./semantic-provider.js";
import { awaitSemanticDeadline, fingerprintFor, providerConfig } from "./service-evidence.js";
import {
	diagnosticText,
	type KnowledgeRetrievalMetrics,
	type KnowledgeSearchContextObject,
	type KnowledgeSearchHit,
	type KnowledgeSearchOptions,
	type KnowledgeSearchResponse,
	type KnowledgeSemanticCandidate,
	type KnowledgeSemanticCandidatesPayload,
	type KnowledgeServiceDependencies,
	type KnowledgeServiceHost,
	type KnowledgeTicketState,
} from "./service-types.js";

function buildSearchContextText(context: string | KnowledgeSearchContextObject | null | undefined): string {
	if (typeof context === "string") return context.slice(0, 1000);
	if (context && typeof context === "object")
		return [
			context.title,
			context.summary,
			Array.isArray(context.entities) ? context.entities.join(", ") : context.entities,
		]
			.filter((value): value is string => typeof value === "string")
			.join(" ")
			.slice(0, 1000);
	return "";
}

function normalizeLegacyCandidates(candidates: unknown): KnowledgeSemanticCandidate[] {
	if (!Array.isArray(candidates)) return [];
	return candidates
		.map((item, index): KnowledgeSemanticCandidate => {
			const record =
				item && typeof item === "object"
					? (item as { path?: unknown; score?: unknown; hash?: unknown })
					: null;
			const path = typeof item === "string" ? item : typeof record?.path === "string" ? record.path : "";
			const score = typeof record?.score === "number" && Number.isFinite(record.score) ? record.score : 0;
			const hash = typeof record?.hash === "string" ? record.hash : undefined;
			return { path, score, hash, rank: index + 1, legacyCandidate: true };
		})
		.filter(
			(item) =>
				typeof item.path === "string" &&
				item.path.length > 0 &&
				!/(?:^|\/)(?:Runs|Explainers)\//i.test(item.path),
		)
		.slice(0, 24);
}

async function fetchIndexSemanticCandidates(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	semanticQuery: string,
	project: string | null | undefined,
	scopeMode: KnowledgeSearchOptions["scopeMode"],
	projectAliases: string[] | undefined,
	controller: AbortController,
	metrics: KnowledgeRetrievalMetrics,
): Promise<{ enabled: boolean; items: KnowledgeSemanticCandidate[] }> {
	const settings = await deps.semantic.readSemanticSettings(service.binding.vaultId);
	if (!settings.enabled) return { enabled: false, items: [] };
	const embedded = await awaitSemanticDeadline(
		embedTexts(providerConfig(settings), [semanticQuery], { signal: controller.signal }),
		controller,
	);
	const fingerprint = fingerprintFor(settings);
	const candidateResult = await service.request("semanticCandidates", {
		vector: embedded.vectors[0],
		fingerprint,
		project,
		scopeMode,
		projectAliases,
		limit: 24,
		minSimilarity: settings.minSimilarity,
	});
	const semanticResult: KnowledgeSemanticCandidatesPayload = Array.isArray(candidateResult)
		? { items: candidateResult, partial: Boolean(candidateResult.partial) }
		: candidateResult && typeof candidateResult === "object"
			? candidateResult
			: { items: [], partial: false };
	const items = (Array.isArray(semanticResult.items) ? semanticResult.items : []).map((item, index) => ({
		...item,
		rank: index + 1,
	}));
	metrics.index.semantic = {
		...(metrics.index.semantic || {}),
		coverage: semanticResult.partial ? "partial" : "complete",
		...(Number.isInteger(semanticResult.scanned) ? { scanned: semanticResult.scanned } : {}),
		...(Number.isInteger(semanticResult.totalEligible)
			? { totalEligible: semanticResult.totalEligible }
			: {}),
	};
	if (semanticResult.partial) metrics.index.semanticPartial = true;
	if (Number.isInteger(semanticResult.scanned)) metrics.index.semanticScanned = semanticResult.scanned;
	if (Number.isInteger(semanticResult.totalEligible))
		metrics.index.semanticTotalEligible = semanticResult.totalEligible;
	return { enabled: true, items };
}

async function collectSemanticCandidates(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	state: KnowledgeTicketState,
	semanticQuery: string,
	limit: number,
	signal: AbortSignal | undefined,
	metrics: KnowledgeRetrievalMetrics,
	scopeMode: KnowledgeSearchOptions["scopeMode"],
	projectAliases: string[] | undefined,
): Promise<{ enabled: boolean; items: KnowledgeSemanticCandidate[]; error: string | null }> {
	let items: KnowledgeSemanticCandidate[] = [];
	let semanticError: string | null = null;
	let semanticEnabled = Boolean(service.semanticCandidateProvider);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("semantic deadline exceeded")), 1500);
	const relayAbort = () => controller.abort(signal?.reason);
	if (signal) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", relayAbort, { once: true });
	}
	try {
		if (service.semanticCandidateProvider) {
			const candidates = await awaitSemanticDeadline(
				service.semanticCandidateProvider({
					query: semanticQuery,
					project: state.project,
					scopeMode,
					projectAliases,
					limit,
					vault: service.binding.vault,
					signal: controller.signal,
				}),
				controller,
			);
			items = normalizeLegacyCandidates(candidates);
		} else {
			const fetched = await fetchIndexSemanticCandidates(
				service,
				deps,
				semanticQuery,
				state.project,
				scopeMode,
				projectAliases,
				controller,
				metrics,
			);
			semanticEnabled = fetched.enabled;
			items = fetched.items;
		}
	} catch (error) {
		semanticError = diagnosticText(error).slice(0, 240);
		metrics.fallbackReason = semanticError;
	} finally {
		clearTimeout(timer);
		if (signal) signal.removeEventListener("abort", relayAbort);
	}
	return { enabled: semanticEnabled, items, error: semanticError };
}

async function applyHybridFusion(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	state: KnowledgeTicketState,
	lexical: KnowledgeSearchResponse,
	semanticQuery: string,
	limit: number,
	signal: AbortSignal | undefined,
	metrics: KnowledgeRetrievalMetrics,
	scopeMode: KnowledgeSearchOptions["scopeMode"],
	projectAliases: string[] | undefined,
): Promise<KnowledgeSearchResponse> {
	const {
		enabled: semanticEnabled,
		items: semanticItems,
		error: semanticError,
	} = await collectSemanticCandidates(
		service,
		deps,
		state,
		semanticQuery,
		limit,
		signal,
		metrics,
		scopeMode,
		projectAliases,
	);
	if (!semanticEnabled) metrics.mode = "lexical-only";
	metrics.semanticCandidates = semanticItems.length;
	const semanticCandidates = semanticItems.filter(
		(item, index, all) => all.findIndex((other) => other.path === item.path) === index,
	);
	let hydrated: { hits: KnowledgeSearchHit[] } = { hits: [] };
	if (semanticCandidates.length)
		hydrated = await service.request("hydrateCandidates", {
			candidates: semanticCandidates,
			project: state.project,
			scopeMode,
			projectAliases,
			limit: 24,
		});
	const lexicalRank = new Map(lexical.hits.map((hit, index) => [hit.path, index + 1]));
	const semanticRank = new Map(semanticItems.map((item, index) => [item.path, item.rank || index + 1]));
	const byPath = new Map([...lexical.hits, ...hydrated.hits].map((hit) => [hit.path, hit]));
	const mergedCandidates = [...byPath.values()]
		.map((hit) => {
			const lr = lexicalRank.get(hit.path);
			const sr = semanticRank.get(hit.path);
			const score = (lr ? 1 / (60 + lr) : 0) + (sr ? 1 / (60 + sr) : 0);
			const legacy = semanticItems.some((item) => item.path === hit.path && item.legacyCandidate);
			return {
				...hit,
				retrieval: lr && sr ? "hybrid" : legacy ? "semantic-candidate" : sr ? "semantic" : "lexical",
				fusionScore: score,
			};
		})
		.sort((a, b) => b.fusionScore - a.fusionScore || a.path.localeCompare(b.path));
	const merged = prioritizeSearchHits(
		mergedCandidates,
		normalizeScopeMode(scopeMode),
		state.project,
		projectAliases,
		Math.max(1, Math.min(12, Number(limit) || 5)),
	);
	metrics.mergedCandidates = merged.length;
	return {
		...lexical,
		hits: merged,
		semantic: {
			enabled: semanticEnabled,
			candidateCount: semanticItems.length,
			acceptedCount: hydrated.hits.length,
			...(metrics.index.semantic ? { coverage: metrics.index.semantic } : {}),
			...(semanticError ? { error: semanticError } : {}),
		},
	};
}

async function applyGraphExpansion(
	service: KnowledgeServiceHost,
	state: KnowledgeTicketState,
	result: KnowledgeSearchResponse,
	limit: number,
	metrics: KnowledgeRetrievalMetrics,
	scopeMode: KnowledgeSearchOptions["scopeMode"],
	projectAliases: string[] | undefined,
): Promise<KnowledgeSearchResponse> {
	// Graph-augmented retrieval: 1-hop expansion over [[links]] and backlinks of the top hits.
	try {
		const seeds = result.hits.slice(0, GRAPH_RETRIEVAL_DEFAULTS.seeds).map((hit) => hit.path);
		const graph = await service.request("graphNeighbors", {
			paths: seeds,
			project: state.project,
			scopeMode,
			projectAliases,
			perSeed: 8,
		});
		const expanded = expandWithGraph(result.hits, graph?.items || [], { limit: Number(limit) || 5 });
		metrics.graphCandidates = (graph?.items || []).length;
		metrics.graphAccepted = expanded.filter((hit) => hit.retrieval === "graph").length;
		const hits = prioritizeGraphHits(expanded, result.hits, {
			...state,
			scopeMode,
			projectAliases,
			limit: Number(limit) || 5,
		});
		return { ...result, hits };
	} catch (error) {
		metrics.graphError = String(error instanceof Error ? error.message : error).slice(0, 200);
		return result;
	}
}

async function requireSearchWikiRead(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	state: KnowledgeTicketState,
	ticket: string,
	cwd: string,
	query: string,
	options: KnowledgeSearchOptions,
) {
	if (options.wikiOnly || options.explainerOnly || deps.config.settings().reviewMode !== "strict") return;
	if (!(await service.ensureCurrentWikiRead(ticket, cwd, state, query)))
		throw new Error(
			"Read a current linked or discovered Wiki page with research_read_knowledge before searching evidence. Wiki discovery search is still allowed.",
		);
}

function retrievalMetrics(lexical: KnowledgeSearchResponse, query: string, options: KnowledgeSearchOptions) {
	return {
		mode: options.wikiOnly || options.explainerOnly ? ("lexical-only" as const) : ("hybrid" as const),
		lexicalCandidates: lexical.hits.length,
		semanticCandidates: 0,
		mergedCandidates: lexical.hits.length,
		query: String(query).slice(0, 2000),
		elapsedMs: 0,
		fallbackReason: null,
		index: { coverage: lexical.coverage, revision: lexical.revision, semantic: lexical.semantic },
	} satisfies KnowledgeRetrievalMetrics;
}

async function retrieveSearchResults(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	state: KnowledgeTicketState,
	lexical: KnowledgeSearchResponse,
	semanticQuery: string,
	options: KnowledgeSearchOptions,
	metrics: KnowledgeRetrievalMetrics,
) {
	const { limit = 5, signal, scopeMode, projectAliases } = options;
	let result = lexical;
	if (!options.wikiOnly && !options.explainerOnly)
		result = await applyHybridFusion(
			service,
			deps,
			state,
			lexical,
			semanticQuery,
			limit,
			signal,
			metrics,
			scopeMode,
			projectAliases,
		);
	if (!options.wikiOnly && !options.explainerOnly && result.hits.length)
		result = await applyGraphExpansion(service, state, result, limit, metrics, scopeMode, projectAliases);
	return {
		...result,
		hits: prioritizeSearchHits(
			result.hits,
			normalizeScopeMode(scopeMode),
			state.project,
			projectAliases,
			Math.max(1, Math.min(12, Number(limit) || 5)),
		),
	};
}

function rememberSearchAnswer(state: KnowledgeTicketState, result: KnowledgeSearchResponse, query: string) {
	state.answerSearch = Object.freeze({
		query,
		revision: result.revision,
		complete: result.complete === true,
		hitCount: result.hits.length,
		hits: result.hits.map((hit) => ({ path: hit.path, hash: hit.hash })),
		at: Date.now(),
	});
}
function rememberWikiSearch(state: KnowledgeTicketState, result: KnowledgeSearchResponse) {
	for (const hit of result.hits) {
		if (hit.kind === "wiki" && !state.linkedWiki.includes(hit.path) && state.linkedWiki.length < 128)
			state.linkedWiki.push(hit.path);
		const receipt = state.reads.get(hit.path);
		if (receipt && receipt.hash === hit.hash && state.linkedWiki.includes(hit.path))
			state.readWiki.set(hit.path, receipt);
	}
}
export async function searchKnowledgeNotes(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	ticket: string,
	cwd: string,
	options: KnowledgeSearchOptions,
): Promise<KnowledgeSearchResponse> {
	const { query, context = null, wikiOnly = false, explainerOnly = false } = options;
	const state = await service.check(ticket, cwd);
	if (!wikiOnly && !explainerOnly) state.answerSearch = null;
	await requireSearchWikiRead(service, deps, state, ticket, cwd, query, options);
	const lexical = await service.request("search", {
		query,
		wikiOnly,
		explainerOnly,
		limit: options.limit ?? 5,
		project: state.project,
		scopeMode: options.scopeMode,
		projectAliases: options.projectAliases,
	});
	const semanticQuery = [String(query), buildSearchContextText(context)]
		.filter(Boolean)
		.join(" ")
		.slice(0, 2000);
	const metrics = retrievalMetrics(lexical, query, options);
	const started = Date.now();
	let result = await retrieveSearchResults(service, deps, state, lexical, semanticQuery, options, metrics);
	metrics.elapsedMs = Date.now() - started;
	result = { ...result, retrievalMetrics: metrics, retrieval: metrics };
	if (!wikiOnly && !explainerOnly) rememberSearchAnswer(state, result, query);
	if (wikiOnly) rememberWikiSearch(state, result);
	return result;
}
