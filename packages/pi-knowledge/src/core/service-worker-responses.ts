import type { GraphNeighbor } from "./graph-retrieval.js";
import type {
	KnowledgeNoteLinksResponse,
	KnowledgeNoteReadResult,
	KnowledgeRecentNote,
	KnowledgeSearchHit,
	KnowledgeSearchResponse,
	KnowledgeSemanticBatchResponse,
	KnowledgeSemanticCandidate,
	KnowledgeSemanticCandidatesPayload,
	KnowledgeStatusResponse,
} from "./service-types.js";

/**
 * Worker payloads by operation, one entry per `KnowledgeWorkerRequestOverloads` overload
 * (service-types.ts); the transport hands them over as `unknown`.
 */
interface KnowledgeWorkerResponses {
	read: KnowledgeNoteReadResult;
	search: KnowledgeSearchResponse;
	status: KnowledgeStatusResponse;
	noteLinks: KnowledgeNoteLinksResponse;
	semanticCandidates:
		| (KnowledgeSemanticCandidate[] & { partial?: boolean })
		| KnowledgeSemanticCandidatesPayload;
	hydrateCandidates: { hits: KnowledgeSearchHit[] };
	graphNeighbors: { items?: GraphNeighbor[] };
	semanticBatch: KnowledgeSemanticBatchResponse;
	changed: { revision?: number; [key: string]: unknown };
	recentNotes: { items: Record<string, unknown>[] };
	recentByCategory: { groups: Record<string, KnowledgeRecentNote[]>; [key: string]: unknown };
}

export type KnowledgeWorkerResponse<Op extends string> = Op extends keyof KnowledgeWorkerResponses
	? KnowledgeWorkerResponses[Op]
	: Record<string, unknown>;
