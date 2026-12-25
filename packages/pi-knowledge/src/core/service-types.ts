import type { KnowledgeCategoryCounts } from "./category-count-cache.js";
import type { KnowledgeBinding, KnowledgeConfigApi } from "./config.js";
import { canRead, noteScope } from "./files.js";
import type { GraphNeighbor } from "./graph-retrieval.js";
import type { KnowledgeScopeMode } from "./index-search-scope.js";
import type { KnowledgeRuntimeHost, KnowledgeWorkerMetadata, ProcessEventEmitter } from "./runtime-host.js";
import type { LocalEmbeddingExecutor } from "./semantic-provider.js";
import type { SemanticSettingsApi } from "./semantic-settings.js";
import type { KnowledgeServiceTransportFactory } from "./service-transport.js";

export type KnowledgeServiceConfig = Pick<
	KnowledgeConfigApi,
	"readKnowledgeBinding" | "withKnowledgeBinding" | "settings"
>;

export interface KnowledgeServiceDependencies {
	runtime: KnowledgeRuntimeHost;
	config: KnowledgeServiceConfig;
	semantic: SemanticSettingsApi;
	transportFactory: KnowledgeServiceTransportFactory;
	emitLegacyPeerEvent: ProcessEventEmitter | null;
}

export interface KnowledgeNoteReadResult {
	path: string;
	title?: string;
	hash?: string | null;
	/** Absent at runtime only when `missing` is true; callers check `missing` before using the body. */
	text: string;
	startLine?: number;
	endLine?: number;
	missing?: boolean;
	truncated?: boolean;
	[key: string]: unknown;
}

export interface KnowledgeSearchHit {
	path: string;
	scope?: "project" | "shared";
	matchedScope?: "project" | "shared" | "other-project";
	projectId?: string;
	title?: string;
	kind?: string;
	hash?: string;
	text?: string;
	rank?: number;
	lexicalScore?: number;
	score?: number;
	fusionScore?: number;
	retrieval?: string;
	startLine?: number;
	endLine?: number;
	[key: string]: unknown;
}

export interface KnowledgeSearchResponse {
	query?: string;
	revision?: number;
	coverage?: string;
	complete?: boolean;
	hits: KnowledgeSearchHit[];
	semantic?: Record<string, unknown>;
	retrievalMetrics?: KnowledgeRetrievalMetrics;
	retrieval?: KnowledgeRetrievalMetrics;
	[key: string]: unknown;
}

export interface KnowledgeStatusResponse {
	revision: number;
	coverage?: string;
	noteCount?: number;
	pendingChanges?: number;
	lastReconciledAt?: string | null;
	problems: unknown[];
	categoryCounts: Record<string, number>;
	stats: Record<string, number>;
	semantic?: Record<string, unknown>;
	semanticScoped?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface KnowledgeRecentNote {
	path: string;
	title?: string;
	[key: string]: unknown;
}

/** Recent notes per category with the counts of the same scope (see index-runtime recentByCategory). */
export interface KnowledgeRecentByCategoryResponse {
	groups: Record<string, KnowledgeRecentNote[]>;
	counts: KnowledgeCategoryCounts;
	[key: string]: unknown;
}

export interface KnowledgeLinkEntry {
	path: string;
	title?: string;
	exists?: boolean;
	[key: string]: unknown;
}

export interface KnowledgeNoteLinksResponse {
	outgoing: KnowledgeLinkEntry[];
	incoming: KnowledgeLinkEntry[];
	[key: string]: unknown;
}

export interface KnowledgeSemanticCandidate {
	path: string;
	score?: number;
	hash?: string;
	rank?: number;
	legacyCandidate?: boolean;
	[key: string]: unknown;
}

export interface KnowledgeSemanticCandidatesPayload {
	items?: KnowledgeSemanticCandidate[];
	partial?: boolean;
	scanned?: number;
	totalEligible?: number;
}

export interface KnowledgeSemanticBatchItem {
	path: string;
	text: string;
	[key: string]: unknown;
}

export interface KnowledgeSemanticBatchResponse {
	items: KnowledgeSemanticBatchItem[];
	partial: boolean;
	truncated?: boolean;
	truncatedNotes?: number;
}

export interface KnowledgeReadReceipt {
	path: string;
	paperDois: string[];
	hash: string;
	startLine: number;
	endLine: number;
	excerptHash: string;
}

export interface KnowledgeAnswerSearch {
	readonly query: string;
	readonly revision: number | undefined;
	readonly complete: boolean;
	readonly hitCount: number;
	readonly hits: readonly { path: string; hash: string | undefined }[];
	readonly at: number;
}

export interface KnowledgeTicketState {
	cwd: string;
	project: string | null | undefined;
	queryHash: string;
	query: string;
	navigation: KnowledgeNoteReadResult[];
	linkedWiki: string[];
	readWiki: Map<string, KnowledgeReadReceipt>;
	reads: Map<string, KnowledgeReadReceipt>;
	createdAt: number;
	answerSearch?: KnowledgeAnswerSearch | null;
}

/**
 * Public view of a checked ticket. Callers of `KnowledgeService.check` look up a
 * receipt only for a page they just read through the same ticket, so the facade
 * types `get` as present; internal evidence code keeps the honest `Map` view.
 */
export interface KnowledgeReceiptLedger extends Map<string, KnowledgeReadReceipt> {
	get(path: string): KnowledgeReadReceipt;
}

export interface KnowledgeCheckedTicket extends KnowledgeTicketState {
	reads: KnowledgeReceiptLedger;
}

export interface KnowledgeDeliveryReceipt {
	path: string;
	hash: string;
	vaultId: string;
	bindingRevision: number;
	role: string;
}

export interface KnowledgeRetrievalMetrics {
	mode: string;
	lexicalCandidates: number;
	semanticCandidates: number;
	mergedCandidates: number;
	query: string;
	elapsedMs: number;
	fallbackReason: string | null;
	degradedToLexical?: boolean;
	embeddingUnavailableReason?: string;
	downloadError?: string;
	graphCandidates?: number;
	graphAccepted?: number;
	graphError?: string;
	index: {
		coverage: string | undefined;
		revision: number | undefined;
		semantic: Record<string, unknown> | undefined;
		semanticPartial?: boolean;
		semanticScanned?: number;
		semanticTotalEligible?: number;
	};
}

export interface KnowledgeSearchContextObject {
	title?: string;
	summary?: string;
	entities?: string | string[];
}

export interface KnowledgeSearchOptions {
	query: string;
	context?: string | KnowledgeSearchContextObject | null;
	scopeMode?: KnowledgeScopeMode;
	projectAliases?: string[];
	wikiOnly?: boolean;
	explainerOnly?: boolean;
	limit?: number;
	signal?: AbortSignal;
}

export type KnowledgeSemanticCandidateProvider = (input: {
	query: string;
	project: string | null | undefined;
	scopeMode?: KnowledgeScopeMode;
	projectAliases?: string[];
	limit: number;
	vault: string;
	signal: AbortSignal;
}) => Promise<unknown> | unknown;

export interface KnowledgeServiceOptions {
	semanticCandidateProvider?: KnowledgeSemanticCandidateProvider | null;
	localEmbedder?: LocalEmbeddingExecutor | null;
	workerVersion?: string;
}

export interface KnowledgeWorkerRequestOverloads {
	request(op: "read", args?: Record<string, unknown>): Promise<KnowledgeNoteReadResult>;
	request(op: "search", args?: Record<string, unknown>): Promise<KnowledgeSearchResponse>;
	request(op: "status", args?: Record<string, unknown>): Promise<KnowledgeStatusResponse>;
	request(op: "noteLinks", args?: Record<string, unknown>): Promise<KnowledgeNoteLinksResponse>;
	request(
		op: "semanticCandidates",
		args?: Record<string, unknown>,
	): Promise<(KnowledgeSemanticCandidate[] & { partial?: boolean }) | KnowledgeSemanticCandidatesPayload>;
	request(op: "hydrateCandidates", args?: Record<string, unknown>): Promise<{ hits: KnowledgeSearchHit[] }>;
	request(op: "graphNeighbors", args?: Record<string, unknown>): Promise<{ items?: GraphNeighbor[] }>;
	request(op: "semanticBatch", args?: Record<string, unknown>): Promise<KnowledgeSemanticBatchResponse>;
	request(
		op: "changed",
		args?: Record<string, unknown>,
	): Promise<{ revision?: number; [key: string]: unknown }>;
	request(op: "recentNotes", args?: Record<string, unknown>): Promise<{ items: Record<string, unknown>[] }>;
	request(op: "recentByCategory", args?: Record<string, unknown>): Promise<KnowledgeRecentByCategoryResponse>;
	request(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface KnowledgeServiceHost extends KnowledgeWorkerRequestOverloads {
	readonly binding: KnowledgeBinding;
	readonly tickets: Map<string, KnowledgeTicketState>;
	readonly semanticCandidateProvider: KnowledgeSemanticCandidateProvider | null;
	readonly localEmbedder: LocalEmbeddingExecutor | null;
	check(ticket: string, cwd: string): Promise<KnowledgeTicketState>;
	read(
		ticket: string,
		cwd: string,
		options: {
			path: string;
			startLine?: number;
			maxChars?: number;
			expectedHash?: string | null;
			scopeMode?: KnowledgeScopeMode;
			projectAliases?: string[];
		},
	): Promise<KnowledgeNoteReadResult>;
	ensureCurrentWikiRead(
		ticket: string,
		cwd: string,
		state: KnowledgeTicketState,
		query: string,
	): Promise<boolean>;
	citationCandidates(ticket: string, cwd: string): Promise<string[]>;
	ensureAnswerSearch(
		ticket: string,
		cwd: string,
		query?: string,
	): Promise<KnowledgeAnswerSearch | null | undefined>;
	materializeCitations(
		ticket: string,
		cwd: string,
		query?: string,
		options?: { refresh?: boolean },
	): Promise<string[]>;
	search(ticket: string, cwd: string, options?: KnowledgeSearchOptions): Promise<KnowledgeSearchResponse>;
}

export interface KnowledgeServicePoolRecord extends Map<string, KnowledgePooledService> {
	transitions: Map<string, Promise<KnowledgePooledService>>;
	requests: Set<Promise<KnowledgePooledService>>;
	closing: Promise<void> | null;
	disposed: boolean;
	dispose(): Promise<void>;
}

export interface KnowledgePooledService extends KnowledgeServiceHost {
	readonly closed: boolean;
	readonly closing: boolean;
	lifecycle: string;
	readonly workerVersion: string;
	readonly workerMetadata: KnowledgeWorkerMetadata;
	readonly pendingRequestCount: number;
	healthCheck(): Promise<KnowledgeStatusResponse>;
	drain(): Promise<void>;
	close(): Promise<void>;
}

export function verifyKnowledgeBinding(
	config: KnowledgeServiceConfig,
	binding: KnowledgeBinding,
): Promise<void> {
	return config.withKnowledgeBinding(binding, async () => undefined);
}

export async function assertCurrentBinding(
	config: KnowledgeServiceConfig,
	binding: KnowledgeBinding,
): Promise<void> {
	const current = await config.readKnowledgeBinding({ fresh: true });
	if (!current || current.vaultId !== binding.vaultId || current.revision !== binding.revision)
		throw new Error("Knowledge binding changed; start a new turn before reading or writing");
}

/** `error?.message || error` as text: the diagnostic shape callers have always received. */
export function diagnosticText(error: unknown): string {
	return String(
		(typeof error === "object" && error !== null && "message" in error && error.message) || error,
	);
}

/** A turn without a project may read shared notes only. */
export function canReadInProject(path: string, project: string | null | undefined): boolean {
	return project ? canRead(path, project) : noteScope(path) === "shared";
}
