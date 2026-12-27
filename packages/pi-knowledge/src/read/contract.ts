/** Package-owned JSON view models for the `pi-knowledge:read` topic. No host, renderer or Node dependency. */
/** Package-owned JSON view models. No host, renderer or Node dependency. */
export type KnowledgeCoverage = "uninitialized" | "indexing" | "partial" | "ready";
export interface KnowledgeBindingSummary {
	vaultId: string;
	revision: number;
	label: string;
}
export interface KnowledgeIndexSummary {
	revision: number;
	coverage: KnowledgeCoverage;
	noteCount: number;
	pendingChanges: number;
	lastReconciledAt: string | null;
}
export interface KnowledgeRecentNote {
	path: string;
	title: string;
	kind: string;
	updatedAt: number;
}
export interface KnowledgeOverview {
	state: "unconfigured" | "bound";
	binding: KnowledgeBindingSummary | null;
	project: string | null;
	index: KnowledgeIndexSummary | null;
	recentNotes: KnowledgeRecentNote[];
}
export interface KnowledgeSearchInput {
	query: string;
	/** The binding revision returned by overview, not the SQLite index revision. */
	revision: number;
	limit?: number;
	/** Omitted preserves shared plus current-project search behavior. */
	scopeMode?: "project-only" | "project-first" | "all";
	/** Explicit project IDs or Vault-relative Projects/<id> paths; never inferred. */
	projectAliases?: string[];
}
export interface KnowledgeSearchHit {
	path: string;
	scope?: "project" | "shared";
	matchedScope?: "project" | "shared" | "other-project";
	projectId?: string;
	title: string;
	kind: string;
	hash: string;
	text: string;
	startLine: number;
	endLine: number;
	lexicalScore?: number;
}
export interface KnowledgeSearchResult {
	query: string;
	revision: number;
	bindingRevision: number;
	coverage: KnowledgeCoverage;
	complete: boolean;
	hits: KnowledgeSearchHit[];
}

export type BuiltinKnowledgeCategory =
	| "wiki"
	| "paper"
	| "method"
	| "software"
	| "dataset"
	| "idea"
	| "project"
	| "run"
	| "journal"
	| "inbox";
export type KnowledgeCategory = string;
export type KnowledgeCategoryOrigin = "builtin" | "user" | "ai" | "discovered";
export interface KnowledgeCategoryView {
	id: string;
	label: string;
	aliases: string[];
	folder?: string;
	builtIn: boolean;
	origin: KnowledgeCategoryOrigin;
	count: number;
	pinned?: boolean;
}
export interface KnowledgeCategoriesInput {
	revision: number;
}
export interface KnowledgeCategoriesResult extends KnowledgeReadScope {
	registryRevision: number;
	categories: KnowledgeCategoryView[];
	discovered: KnowledgeCategoryView[];
	counts: Record<string, number>;
	warnings?: string[];
}
export interface KnowledgeReadScope {
	revision: number;
	bindingRevision: number;
	project: string | null;
}
export interface KnowledgeReadNoteInput {
	path: string;
	revision: number;
	startLine?: number;
	expectedHash?: string;
}
export interface KnowledgeNoteSnippet {
	text: string;
	startLine: number;
	endLine: number;
	totalLines: number;
	truncated: boolean;
}
export type KnowledgeReadNoteResult = KnowledgeReadScope &
	(
		| { path: string; missing: true }
		| ({
				path: string;
				missing: false;
				title: string;
				kind: string;
				category: KnowledgeCategory;
				hash: string;
				humanReview: KnowledgeNoteSnippet | null;
				pending: Array<{ kind: string; revision: number }>;
		  } & KnowledgeNoteSnippet)
	);
export interface KnowledgeLinksInput {
	path: string;
	revision: number;
}
export interface KnowledgeLink {
	path: string;
	title: string;
	exists: boolean;
}
export interface KnowledgeLinksResult extends KnowledgeReadScope {
	path: string;
	title: string;
	outgoing: KnowledgeLink[];
	incoming: KnowledgeLink[];
}
export interface KnowledgeGraphInput {
	revision: number;
	limit?: number;
	view?: "semantic" | "all";
	mergeMirrors?: boolean;
}
export interface KnowledgeGraphResult extends KnowledgeReadScope {
	nodes: Array<{
		path: string;
		title: string;
		kind: string;
		category?: string;
		degree: number;
		warnings?: string[];
	}>;
	edges: Array<{ source: string; target: string }>;
	totalNotes: number;
	semantic: import("../core/semantic-model.js").SemanticGraph & {
		totalNotes: number;
		view: "semantic" | "all";
		mergeMirrors: boolean;
		health: {
			isolated: number;
			duplicates: number;
			infrastructure: number;
			truncated: boolean;
			candidateNodes: number;
			candidateLimit: number;
		};
	};
}
export interface KnowledgeJobsInput {
	revision: number;
	offset?: number;
	limit?: number;
}
export interface KnowledgeJob {
	key: string;
	kind: string;
	path: string;
	scope: string;
	revision: number;
	updated: string;
}
export interface KnowledgeJobsResult extends KnowledgeReadScope {
	items: KnowledgeJob[];
	total: number;
	offset: number;
	nextOffset: number | null;
}
export interface KnowledgeRecentByCategoryInput {
	revision: number;
	limit?: number;
}
export interface KnowledgeRecentByCategoryResult extends KnowledgeReadScope {
	groups: Record<string, KnowledgeRecentNote[]>;
	counts: Record<string, number>;
}

import type { KnowledgeProposalTier } from "../core/wiki-tier.js";

export type { KnowledgeProposalTier };

export interface KnowledgeReviewsInput {
	revision: number;
	offset?: number;
	limit?: number;
}
export interface KnowledgeReviewItem {
	id: string;
	path: string;
	title: string;
	status: string;
	proposalHash: string;
	expiresAt: number;
	expired: boolean;
	bindingChanged: boolean;
	tier?: KnowledgeProposalTier;
	batchId?: string;
}
export interface KnowledgeReviewsResult {
	bindingRevision: number;
	project: string | null;
	items: KnowledgeReviewItem[];
	problems: { id: string; error: string }[];
	total: number;
	offset: number;
	nextOffset: number | null;
}
export interface KnowledgePreviewReviewInput {
	revision: number;
	id: string;
	expectedProposalHash: string;
}
/** Read-only snapshot. This result grants no authority to apply or reject a proposal. */
export interface KnowledgePreviewReviewResult {
	bindingRevision: number;
	id: string;
	path: string;
	project: string;
	status: string;
	proposalHash: string;
	title: string;
	rationale: string;
	before: string;
	after: string;
	protectedText: string;
	sources: {
		kind?: "vault" | "workspace";
		path: string;
		hash: string | null;
		bytes?: number;
		startLine: number;
		endLine: number;
		excerptHash: string;
		paperDois?: string[];
		currentHash: string | null;
		changed: boolean;
		error: string | null;
	}[];
	expired: boolean;
	targetChanged: boolean;
	canApply: boolean;
	expiresAt: number;
	scientificallyVerified: false;
	tier?: KnowledgeProposalTier;
	batchId?: string;
}
export interface KnowledgeRejectReviewInput {
	revision: number;
	id: string;
	expectedProposalHash: string;
}
export interface KnowledgeRejectReviewResult {
	id: string;
	status: "rejected";
	vaultWritten: false;
	reviewRecorded: boolean;
}
export interface KnowledgeApplyReviewInput {
	revision: number;
	id: string;
	expectedProposalHash: string;
}
export interface KnowledgeApplyReviewResult {
	id: string;
	status: "applied";
	path: string;
	vaultWritten: true;
	reviewRecorded: boolean;
	indexed: boolean;
	recovered: boolean;
	recordError: string | null;
	indexError: string | null;
	tier?: KnowledgeProposalTier;
	batchId?: string;
	autoApplied?: boolean;
}
export interface KnowledgeReviewHistoryInput {
	revision: number;
}
export interface KnowledgeReviewHistoryResult {
	bindingRevision: number;
	project: string;
	items: {
		id: string;
		path: string;
		beforeHash: string | null;
		afterHash: string;
		reviewedAt: number;
		reviewMethod: string;
		tier?: KnowledgeProposalTier;
		batchId?: string;
		autoApplied?: boolean;
	}[];
}
export interface KnowledgeUndoReviewInput {
	revision: number;
	id: string;
	expectedHash: string;
}
export interface KnowledgeUndoReviewResult {
	status: "reverted";
	path: string;
}
