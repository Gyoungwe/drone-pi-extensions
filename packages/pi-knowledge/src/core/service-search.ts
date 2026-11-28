import { expandWithGraph, GRAPH_RETRIEVAL_DEFAULTS } from "./graph-retrieval.js";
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
): Promise<KnowledgeSearchResponse> {
	const {
		enabled: semanticEnabled,
		items: semanticItems,
		error: semanticError,
	} = await collectSemanticCandidates(service, deps, state, semanticQuery, limit, signal, metrics);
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
			limit: 24,
		});
	const lexicalRank = new Map(lexical.hits.map((hit, index) => [hit.path, index + 1]));
	const semanticRank = new Map(semanticItems.map((item, index) => [item.path, item.rank || index + 1]));
	const byPath = new Map([...lexical.hits, ...hydrated.hits].map((hit) => [hit.path, hit]));
	const merged = [...byPath.values()]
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
		.sort((a, b) => b.fusionScore - a.fusionScore || a.path.localeCompare(b.path))
		.slice(0, Math.max(1, Math.min(12, Number(limit) || 5)));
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
): Promise<KnowledgeSearchResponse> {
	// Graph-augmented retrieval: 1-hop expansion over [[links]] and backlinks of the top hits.
	try {
		const seeds = result.hits.slice(0, GRAPH_RETRIEVAL_DEFAULTS.seeds).map((hit) => hit.path);
		const graph = await service.request("graphNeighbors", {
			paths: seeds,
			project: state.project,
			perSeed: 8,
		});
		const expanded = expandWithGraph(result.hits, graph?.items || [], { limit: Number(limit) || 5 });
		metrics.graphCandidates = (graph?.items || []).length;
		metrics.graphAccepted = expanded.filter((hit) => hit.retrieval === "graph").length;
		return { ...result, hits: expanded };
	} catch (error) {
		metrics.graphError = String(error instanceof Error ? error.message : error).slice(0, 200);
		return result;
	}
}

export async function searchKnowledgeNotes(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	ticket: string,
	cwd: string,
	{
		query,
		context = null,
		wikiOnly = false,
		explainerOnly = false,
		limit = 5,
		signal,
	}: KnowledgeSearchOptions,
): Promise<KnowledgeSearchResponse> {
	const state = await service.check(ticket, cwd);
	if (!wikiOnly && !explainerOnly) state.answerSearch = null; // a newer failed evidence attempt cannot reuse old success
	if (!wikiOnly && !explainerOnly && (await deps.reviewPolicy.readReviewMode()) === "strict") {
		if (!(await service.ensureCurrentWikiRead(ticket, cwd, state, query)))
			throw new Error(
				"Read a current linked or discovered Wiki page with research_read_knowledge before searching evidence. Wiki discovery search is still allowed.",
			);
	}
	const lexical = await service.request("search", {
		query,
		wikiOnly,
		explainerOnly,
		limit,
		project: state.project,
	});
	let result: KnowledgeSearchResponse = lexical;
	const semanticQuery = [String(query), buildSearchContextText(context)]
		.filter(Boolean)
		.join(" ")
		.slice(0, 2000);
	const metrics: KnowledgeRetrievalMetrics = {
		mode: wikiOnly || explainerOnly ? "lexical-only" : "hybrid",
		lexicalCandidates: lexical.hits.length,
		semanticCandidates: 0,
		mergedCandidates: lexical.hits.length,
		query: String(query).slice(0, 2000),
		elapsedMs: 0,
		fallbackReason: null,
		index: { coverage: lexical.coverage, revision: lexical.revision, semantic: lexical.semantic },
	};
	const started = Date.now();
	if (!wikiOnly && !explainerOnly)
		result = await applyHybridFusion(service, deps, state, lexical, semanticQuery, limit, signal, metrics);
	if (!wikiOnly && !explainerOnly && result.hits?.length)
		result = await applyGraphExpansion(service, state, result, limit, metrics);
	metrics.elapsedMs = Date.now() - started;
	result = { ...result, retrievalMetrics: metrics, retrieval: metrics };
	if (!wikiOnly && !explainerOnly)
		state.answerSearch = Object.freeze({
			query,
			revision: result.revision,
			complete: result.complete === true,
			hitCount: result.hits.length,
			hits: result.hits.map((hit) => ({ path: hit.path, hash: hit.hash })),
			at: Date.now(),
		});
	if (wikiOnly) {
		// A discovery hit is a candidate, not a read. The candidate must still be opened.
		for (const hit of result.hits || []) {
			if (hit.kind === "wiki" && !state.linkedWiki.includes(hit.path) && state.linkedWiki.length < 128)
				state.linkedWiki.push(hit.path);
			const receipt = state.reads.get(hit.path);
			if (receipt && receipt.hash === hit.hash && state.linkedWiki.includes(hit.path))
				state.readWiki.set(hit.path, receipt);
		}
	}
	return result;
}
