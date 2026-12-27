/**
 * Library export (`"."` → `dist/lib.mjs`): the contract a host may compile against. It registers
 * nothing; the Pi entries are `dist/index.mjs` and `dist/index.readonly.mjs` (README "Contract").
 */

export {
	CREDENTIAL_BRAND,
	CREDENTIAL_TOPIC,
	type CredentialReply,
	type CredentialRequest,
} from "./cloud/cloud-config.js";
export {
	CATEGORY_REGISTRY_REL_PATH,
	CATEGORY_REGISTRY_SCHEMA,
	CategoryRegistryConflictError,
	isValidDynamicCategorySlug,
	MAX_CUSTOM_CATEGORIES,
	normalizeCategoryToken,
	readVaultCategoryRegistry,
	type VaultCategoryEntry,
	type VaultCategoryRegistry,
} from "./core/category-registry.js";
export {
	type CategoryMutationAction,
	type CategoryMutationInput,
	type CategoryMutationResult,
	findCategoryCollision,
	mutateVaultCategoryRegistry,
} from "./core/category-registry-write.js";
export {
	type CanvasNodeStatus,
	type CanvasRelinkEntry,
	type CanvasRelinkOptions,
	type CanvasRelinkResult,
	type CanvasRelinkStats,
	relinkCanvas,
} from "./core/kb-tidy-canvas-relink.js";
export {
	type AiClassifyCandidate,
	type AiClassifySuggestion,
	buildAiClassifyCandidate,
	classifyNoteForModeB,
	enrichFrontmatterGentle,
	type GentleFrontmatterPatch,
	type ModeBClassification,
	type ModeBNoteType,
} from "./core/kb-tidy-classify.js";
export {
	type DataviewDqlRewrite,
	type DataviewManualReviewItem,
	type DataviewRewriteKind,
	type DataviewRewriteResult,
	rewriteDataviewBlocks,
} from "./core/kb-tidy-dataview.js";
export {
	applyAiSuggestionsToPlan,
	DEFAULT_MAX_NON_MD_PER_DIR,
	DEFAULT_MAX_PDF_BYTES,
	DEFAULT_MAX_TABLE_BYTES,
	MODE_B_SCHEMA,
	type ModeBItemKind,
	type ModeBMigrationItem,
	type ModeBMigrationPlan,
	type ModeBPlanOptions,
	planModeBMigration,
} from "./core/kb-tidy-mode-b.js";
export {
	applyModeBMigration,
	type ModeBApplyOptions,
	type ModeBMigrationResult,
	renameCaseSafe,
	rollbackModeBMigration,
} from "./core/kb-tidy-mode-b-apply.js";
export type {
	ComputeRunEntry,
	ExternalSourceEntry,
	IndexNoteItem,
} from "./core/kb-tidy-runs-index.js";
export { allocateProjectSlugs, slugifyProjectName } from "./core/kb-tidy-slug.js";
export {
	categoryForType,
	classifyNoteCategory,
	KNOWLEDGE_CATEGORIES,
	KNOWLEDGE_CATEGORY_DESCRIPTORS,
	type KnowledgeCategoryDescriptor,
	type NoteCategory,
	noteCategory,
} from "./core/note-category.js";
export { SETTINGS_KEY, UNCONFIGURED_HINT } from "./core/settings.js";
export { targetWikiPath } from "./core/wiki-policy.js";
export { createKnowledgeWikiReview } from "./core/wiki-review.js";
export type {
	WikiHistoryItem,
	WikiReviewAuthority,
	WikiStageInput,
} from "./core/wiki-review-support.js";
export {
	classifyKnowledgeProposalTier,
	decorateK1AutoNote,
	hasWikiContentRisk,
	isStrictAppendOnly,
	type KnowledgeProposalTier,
	type KnowledgeProposalTierInput,
	type KnowledgeProposalTierResult,
	normalizeBatchId,
} from "./core/wiki-tier.js";
export {
	CATEGORIES_TOPIC,
	READ_TOPIC,
	REVIEW_TOPIC,
	TIDY_TOPIC,
	type TopicRequest,
} from "./extension/topic-request.js";
export type * from "./read/contract.js";
export {
	type ModeBApplyInput,
	type ModeBPlanInput,
	type ModeBUndoInput,
	validateModeBPaths,
} from "./tidy/tidy-service.js";
