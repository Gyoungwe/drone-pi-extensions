/**
 * Multi-arm Reciprocal Rank Fusion (RRF) with:
 * - Pre-fusion per-arm source capping (`cap_per_source`) so a single long note's chunks
 *   cannot crowd out other relevant notes in any retrieval arm.
 * - Temporal recency arm reusing existing `semantic_chunks.mtime` / `notes.signature`
 *   (zero schema migration).
 */

export interface ArmEntry {
	readonly path: string;
	readonly rank?: number;
	readonly score?: number;
	readonly mtime?: string | number | null;
	readonly legacyCandidate?: boolean;
}

export interface TemporalIntent {
	readonly hasTemporalIntent: boolean;
	readonly weight: number;
}

export interface HybridFusionWeights {
	readonly lexical: number;
	readonly semantic: number;
	readonly graph: number;
	readonly temporal: number;
}

export interface HybridFusionOptions<THit extends { path: string }> {
	readonly lexical: readonly THit[];
	readonly semantic?: readonly ArmEntry[];
	readonly graph?: readonly ArmEntry[];
	readonly temporal?: readonly ArmEntry[];
	readonly hydratedByPath?: ReadonlyMap<string, THit>;
	readonly k?: number;
	readonly capPerSource?: number;
	readonly weights?: Partial<HybridFusionWeights>;
}

export interface FusedHybridHit {
	readonly path: string;
	readonly fusionScore: number;
	readonly retrieval: string;
	readonly armRanks: {
		readonly lexical?: number;
		readonly semantic?: number;
		readonly graph?: number;
		readonly temporal?: number;
	};
}

export const DEFAULT_RRF_K = 60;
export const DEFAULT_CAP_PER_SOURCE = 2;

const TEMPORAL_QUERY_RE =
	/(?:最近|近期|最新|刚刚|刚才|今天|昨天|前天|本周|上周|本月|上月|今年|去年|近来|日前|latest|recent|recently|newest|today|yesterday|this\s+week|last\s+week|this\s+month|last\s+month|\b202\d\b)/i;

/** Detects Chinese/English temporal intent in a query and returns the temporal arm weight. */
export function detectTemporalIntent(query: string): TemporalIntent {
	const hasTemporalIntent = TEMPORAL_QUERY_RE.test(String(query || ""));
	return {
		hasTemporalIntent,
		weight: hasTemporalIntent ? 0.75 : 0.15,
	};
}

/**
 * Parses `semantic_chunks.mtime` or `notes.signature` (`"<epochMs>:<size>"`, epoch ms, or ISO string)
 * into a numeric timestamp in milliseconds without requiring any schema migration.
 */
export function parseChunkMtimeMs(mtime: string | number | null | undefined): number {
	if (typeof mtime === "number") return Number.isFinite(mtime) && mtime > 0 ? mtime : 0;
	if (typeof mtime !== "string") return 0;
	const trimmed = mtime.trim();
	if (!trimmed) return 0;
	const head = trimmed.split(":", 1)[0] ?? "";
	const numeric = Number(head);
	if (Number.isFinite(numeric) && numeric > 0) return numeric;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Enforces strict per-source capping BEFORE RRF fusion so one long document with many chunks
 * cannot monopolize a retrieval arm.
 */
export function capArmPerSource<T extends { readonly path: string }>(
	items: readonly T[],
	capPerSource: number = DEFAULT_CAP_PER_SOURCE,
): T[] {
	const resolvedCap = Number.isNaN(capPerSource) ? DEFAULT_CAP_PER_SOURCE : capPerSource;
	if (resolvedCap <= 0) return [];
	const cap = Number.isFinite(resolvedCap) ? Math.floor(resolvedCap) : Number.POSITIVE_INFINITY;
	const seen = new Map<string, number>();
	const kept: T[] = [];
	for (const item of items) {
		if (!item?.path) continue;
		const count = seen.get(item.path) ?? 0;
		if (count >= cap) continue;
		seen.set(item.path, count + 1);
		kept.push(item);
	}
	return kept;
}

/** Builds a recency-ranked temporal arm from candidates carrying `mtime`, capped per source. */
export function buildTemporalArm<
	T extends { readonly path: string; readonly mtime?: string | number | null },
>(
	candidates: readonly T[],
	options: { readonly capPerSource?: number; readonly limit?: number } = {},
): Array<T & { readonly mtimeMs: number; readonly rank: number }> {
	const limit = Math.max(1, Math.min(64, Math.floor(options.limit ?? 24)));
	const ranked = candidates
		.map((item) => ({ ...item, mtimeMs: parseChunkMtimeMs(item.mtime) }))
		.filter((item) => item.mtimeMs > 0)
		.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
	const capped = capArmPerSource(ranked, options.capPerSource ?? DEFAULT_CAP_PER_SOURCE).slice(0, limit);
	return capped.map((item, index) => ({ ...item, rank: index + 1 }));
}

function accumulateArm(
	items: readonly ArmEntry[],
	weight: number,
	k: number,
	capPerSource: number,
	scores: Map<string, number>,
	bestRank: Map<string, number>,
): void {
	if (!(weight > 0) || !items.length) return;
	const capped = capArmPerSource(items, capPerSource);
	for (let index = 0; index < capped.length; index++) {
		const item = capped[index];
		const rank = index + 1;
		scores.set(item.path, (scores.get(item.path) ?? 0) + weight / (k + rank));
		const prev = bestRank.get(item.path);
		if (prev === undefined || rank < prev) bestRank.set(item.path, rank);
	}
}

/**
 * Fuses BM25 lexical, semantic vector, graph, and temporal arms via weighted RRF (`k=60`)
 * after applying `cap_per_source` independently to every arm.
 */
export function fuseHybridArms<THit extends { path: string }>(
	options: HybridFusionOptions<THit>,
): Array<THit & FusedHybridHit> {
	const k =
		typeof options.k === "number" && Number.isFinite(options.k) && options.k > 0 ? options.k : DEFAULT_RRF_K;
	const capPerSource = options.capPerSource ?? DEFAULT_CAP_PER_SOURCE;
	const weights: HybridFusionWeights = {
		lexical: options.weights?.lexical ?? 1,
		semantic: options.weights?.semantic ?? 1,
		graph: options.weights?.graph ?? 0.5,
		temporal: options.weights?.temporal ?? 0.15,
	};

	const scores = new Map<string, number>();
	const lexicalRank = new Map<string, number>();
	const semanticRank = new Map<string, number>();
	const graphRank = new Map<string, number>();
	const temporalRank = new Map<string, number>();

	accumulateArm(options.lexical, weights.lexical, k, capPerSource, scores, lexicalRank);
	accumulateArm(options.semantic ?? [], weights.semantic, k, capPerSource, scores, semanticRank);
	accumulateArm(options.graph ?? [], weights.graph, k, capPerSource, scores, graphRank);
	accumulateArm(options.temporal ?? [], weights.temporal, k, capPerSource, scores, temporalRank);

	const byPath = new Map<string, THit>();
	for (const hit of options.lexical) {
		if (!byPath.has(hit.path)) byPath.set(hit.path, hit);
	}
	if (options.hydratedByPath) {
		for (const [path, hit] of options.hydratedByPath) {
			if (!byPath.has(path)) byPath.set(path, hit);
		}
	}

	const legacyPaths = new Set(
		(options.semantic ?? []).filter((item) => item.legacyCandidate).map((item) => item.path),
	);

	const merged: Array<THit & FusedHybridHit> = [];
	for (const [path, hit] of byPath) {
		const lr = lexicalRank.get(path);
		const sr = semanticRank.get(path);
		const gr = graphRank.get(path);
		const tr = temporalRank.get(path);
		const fusionScore = scores.get(path) ?? 0;
		const retrieval =
			lr && sr
				? "hybrid"
				: legacyPaths.has(path)
					? "semantic-candidate"
					: sr
						? "semantic"
						: lr
							? "lexical"
							: gr
								? "graph"
								: tr
									? "temporal"
									: "lexical";
		merged.push({
			...hit,
			retrieval,
			fusionScore,
			armRanks: {
				...(lr !== undefined ? { lexical: lr } : {}),
				...(sr !== undefined ? { semantic: sr } : {}),
				...(gr !== undefined ? { graph: gr } : {}),
				...(tr !== undefined ? { temporal: tr } : {}),
			},
		});
	}

	return merged.sort((a, b) => b.fusionScore - a.fusionScore || a.path.localeCompare(b.path));
}

/** Classifies an embedding error into structured PM-474 JSON-serializable degradation fields. */
export function classifyEmbeddingDegradation(errorMessage: string | null | undefined): {
	readonly degradedToLexical: boolean;
	readonly embeddingUnavailableReason?: string;
	readonly downloadError?: string;
} {
	const msg = typeof errorMessage === "string" ? errorMessage.trim() : "";
	if (!msg) return { degradedToLexical: false };
	if (/download|mirror|sha-?256|checksum|enotfound|fetch/i.test(msg)) {
		return {
			degradedToLexical: true,
			embeddingUnavailableReason: "download-failed",
			downloadError: msg,
		};
	}
	if (/timed?\s*out|deadline/i.test(msg)) {
		return { degradedToLexical: true, embeddingUnavailableReason: "timeout" };
	}
	if (/not installed|not configured|disabled/i.test(msg)) {
		return { degradedToLexical: true, embeddingUnavailableReason: "not-installed" };
	}
	return { degradedToLexical: true, embeddingUnavailableReason: "inference-error" };
}

export function buildSemanticResponseMeta(
	semanticEnabled: boolean,
	candidateCount: number,
	acceptedCount: number,
	semanticError: string | null,
	metrics: {
		mode: string;
		degradedToLexical?: boolean;
		embeddingUnavailableReason?: string;
		downloadError?: string;
		index: { semantic: Record<string, unknown> | undefined };
	},
) {
	const degradation = classifyEmbeddingDegradation(semanticError);
	metrics.degradedToLexical = degradation.degradedToLexical;
	if (degradation.embeddingUnavailableReason)
		metrics.embeddingUnavailableReason = degradation.embeddingUnavailableReason;
	if (degradation.downloadError) metrics.downloadError = degradation.downloadError;
	if (!semanticEnabled || degradation.degradedToLexical) metrics.mode = "lexical-only";
	return {
		enabled: semanticEnabled,
		candidateCount,
		acceptedCount,
		degradedToLexical: degradation.degradedToLexical,
		...(degradation.embeddingUnavailableReason
			? { embeddingUnavailableReason: degradation.embeddingUnavailableReason }
			: {}),
		...(degradation.downloadError ? { downloadError: degradation.downloadError } : {}),
		...(metrics.index.semantic ? { coverage: metrics.index.semantic } : {}),
		...(semanticError ? { error: semanticError } : {}),
	};
}

export function buildSearchContextText(
	context: string | { title?: string; summary?: string; entities?: string | string[] } | null | undefined,
): string {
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

export function normalizeLegacyCandidates(candidates: unknown): Array<{
	path: string;
	score: number;
	hash?: string;
	rank: number;
	legacyCandidate: boolean;
}> {
	if (!Array.isArray(candidates)) return [];
	return candidates
		.map((item, index) => {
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
