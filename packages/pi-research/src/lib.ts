/**
 * Library export (`"."`, README "Library API"). Hosts inject workspace, project, authorization and
 * transport ports. Never an extension entry: Pi loads `index.mjs` and `index.readonly.mjs`.
 */
export { type ResearchConfig, researchConfig, researchEnv, type ZoteroSettings } from "./config.js";
export * from "./connectors/tools.js";
export * as claimBindings from "./core/claim-bindings.js";
export {
	CLAIM_BINDING_SCHEMA,
	type ClaimBinding,
	type ClaimBindingSource,
	type ClaimReadRecord,
	type ClaimSourceRecord,
	claimBindingRefs,
	validateClaimBindings,
} from "./core/claim-bindings.js";
export * as institutionalAccess from "./core/institutional-access.js";
export {
	detectAndSaveTemplateFromUrl,
	emptyInstitutionalConfig,
	INSTITUTIONAL_AGENT_DIR,
	INSTITUTIONAL_CONFIG_NAME,
	INSTITUTIONAL_CONFIG_PATH,
	type InstitutionalConfig,
	type InstitutionalConfigIo,
	loadInstitutionalConfig,
	normalizeInstitutionalConfig,
	saveInstitutionalConfig,
} from "./core/institutional-access.js";
export * as institutionalProxy from "./core/institutional-proxy.js";
export {
	buildProxiedUrl,
	inferEzproxyTemplateFromUrl,
} from "./core/institutional-proxy.js";
export * as literatureOperations from "./core/literature-operations.js";
export {
	createLiteratureOperations,
	type DestinationRecovery,
	destinationRecovery,
	type LiteratureDestinationReceipt,
	type LiteratureOperationInput,
	type LiteratureOperationJournal,
	type LiteratureOperationLocation,
	type LiteratureOperationPorts,
	type LiteratureOperationReceipt,
	type LiteratureOperationRecord,
	type LiteratureOperationVerifier,
	type LiteratureWriteRecord,
	literatureOperationId,
	type ZoteroWriteReceipt,
} from "./core/literature-operations.js";
export * as literatureReceipt from "./core/literature-receipt.js";
export {
	exactDoiItems,
	type LiteratureItem,
	type LiteratureReceipt,
	type LiteratureReceiptOptions,
	normalizeDoi,
	verifyLiteratureReceipt,
} from "./core/literature-receipt.js";
export * as openAccess from "./core/open-access.js";
export {
	contactEmail,
	normalizePmcid,
	normalizePmid,
	OA_DEFAULT_TIMEOUT_MS,
	OA_MAX_CANDIDATES,
	OA_SOURCES,
	type OpenAccessCandidate,
	type OpenAccessOptions,
	type OpenAccessQuery,
	type OpenAccessResolution,
	PMC_CLOUD_BASE,
	pmcCloudHttps,
	resolveOpenAccess,
} from "./core/open-access.js";
export * as receiptJournal from "./core/receipt-journal.js";
export {
	createResearchReceiptJournal,
	type ResearchJournalPorts,
	type ResearchJournalWorkspace,
} from "./core/receipt-journal.js";
export * as receiptJournalPolicy from "./core/receipt-journal-policy.js";
export {
	CORE_RESEARCH_RECEIPT_TOOLS,
	type CoreResearchReceiptTool,
	ReceiptJournalBuffer,
	type ReceiptJournalBufferOptions,
	type ReceiptJournalSnapshot,
	type ResearchReceiptEvent,
	receiptBelongsToRun,
	shouldRecordResearchReceipt,
} from "./core/receipt-journal-policy.js";
export {
	breakerLimits,
	type ResearchBreakerBudget,
	type ResearchContextEviction,
	type ResearchContextPressure,
	type ResearchUsageSample,
	SLOW_PATH_LIMITS,
	type SlowPathBreakerReceipt,
	type SlowPathTrip,
} from "./core/research-breaker.js";
export * from "./core/research-delivery.js";
export {
	FAST_PATH_DENIED_TOOLS,
	FAST_PATH_ESCALATION_REASONS,
	FAST_PATH_LIMITS,
	FAST_PATH_READONLY_TOOLS,
	type FastPathEscalationReason,
	type FastPathProgress,
	fastPathAllows,
	type ResearchExecutionMode,
	type ResearchToolStep,
} from "./core/research-fast-path.js";
export * as researchLoop from "./core/research-loop.js";
export {
	createResearchLoop,
	RESEARCH_STAGES,
	type ResearchLoopPorts,
	type ResearchLoopWorkspace,
} from "./core/research-loop.js";
export * as researchRunUi from "./core/research-run-ui.js";
export {
	getResearchRun,
	listResearchRuns,
	type ResearchRunUiDetailInput,
	type ResearchRunUiListInput,
} from "./core/research-run-ui.js";
export * as runProvenance from "./core/run-provenance.js";
export {
	type ExecutionReceiptInput,
	observeExecutionReceipt,
	type ProvenanceFileDeclaration,
	type ProvenanceSnapshot,
	type RunProvenanceInput,
	type RunProvenanceManifest,
	type RunProvenanceResult,
	readMethodsFacts,
	recordRunProvenance,
	saveMethodsSection,
	type WorkspaceConfig,
	type WorkspaceConfigLoader,
} from "./core/run-provenance.js";
export * as sourceArchive from "./core/source-archive.js";
export {
	archiveSource,
	type SourceArchivePorts,
	type SourceArchiveWorkspace,
	sourceStatus,
} from "./core/source-archive.js";
export * as sourceArchivePolicy from "./core/source-archive-policy.js";
export {
	type CloudflareAskCopy,
	type ContentValidation,
	cloudflareAskCopy,
	DEFAULT_MAX_BYTES,
	DEFAULT_TIMEOUT_MS,
	hasMagic,
	isWithin,
	looksLikeChallenge,
	looksLikeCloudflare,
	normalizeMetadata,
	SOURCE_CATEGORIES,
	type SourceCategory,
	type SourceMetadata,
	safeFilename,
	validateContent,
	validateRunDir,
} from "./core/source-archive-policy.js";
export * as sourceDelivery from "./core/source-delivery.js";
export {
	assessManualPage,
	type DeliveryContract,
	deliveryContract,
	hasPaperCitation,
	PAPER_EVIDENCE_GUIDANCE,
	RESEARCH_ANSWER_GUIDANCE,
	requiresPaperEvidence,
} from "./core/source-delivery.js";
export * as zoteroIdentity from "./core/zotero-identity.js";
export {
	findZoteroItemsByIdentity,
	isValidZoteroDoi,
	isZoteroItemKey,
	normalizeZoteroDoi,
	summarizeZoteroAttachments,
	ZOTERO_KEY_PATTERN,
	type ZoteroAttachmentIdentity,
	type ZoteroIdentityItem,
	type ZoteroIdentityQuery,
	zoteroItemDoi,
} from "./core/zotero-identity.js";
export * as zoteroLibrary from "./core/zotero-library.js";
export { zoteroLibraryEnvValue, zoteroLibraryPath } from "./core/zotero-library.js";
export * as zoteroReconcile from "./core/zotero-reconcile.js";
export {
	lookupZoteroByDoi,
	type ZoteroListResponse,
	type ZoteroReadRequest,
	type ZoteroReconcileContext,
	type ZoteroReconcileExpectation,
} from "./core/zotero-reconcile.js";
export * as zoteroReconcileRuntime from "./core/zotero-reconcile-runtime.js";
export {
	createCompositeZoteroReconciler,
	createLocalZoteroReconciler,
	createZoteroReconciler,
} from "./core/zotero-reconcile-runtime.js";
export * as zoteroSetup from "./core/zotero-setup.js";
export {
	mergeZoteroMcpConfig,
	readZoteroMcpConfig,
	remainingZoteroSetupSteps,
	ZOTERO_SETUP_BINDING,
	type ZoteroMcpServerEntry,
	type ZoteroSetupStatus,
	zoteroMcpSpec,
} from "./core/zotero-setup.js";
export * as zoteroSetupRuntime from "./core/zotero-setup-runtime.js";
export {
	bootstrapZotero,
	inspectZotero,
	installUv,
	installZoteroMcp,
	probeZoteroLocalApi,
	readZoteroMcp,
	registerZoteroMcp,
	resolveInstallers,
	resolveZoteroCommands,
	setupZoteroAgentMessage,
	uvBootstrapCommand,
} from "./core/zotero-setup-runtime.js";
export * as zoteroWrite from "./core/zotero-write.js";
export {
	type ConnectorZoteroItem,
	connectorTargetId,
	type NormalizedZoteroAttachment,
	type NormalizedZoteroItem,
	normalizeZoteroAttachment,
	normalizeZoteroItem,
	toConnectorItem,
	toWebApiItem,
	type WebApiZoteroItem,
	ZOTERO_ITEM_SPECS,
	ZOTERO_ITEM_TYPES,
	ZOTERO_WRITE_LIMITS,
	type ZoteroCreator,
	type ZoteroWriteInput,
} from "./core/zotero-write.js";
export * as zoteroWriteRuntime from "./core/zotero-write-runtime.js";
export {
	connectorSaveTarget,
	describeZoteroSavePlan,
	describeZoteroUpdatePlan,
	executeZoteroSave,
	executeZoteroUpdate,
	localApiChildren,
	localApiSearchByDoi,
	localServerId,
	prepareZoteroSave,
	prepareZoteroUpdate,
	probeZoteroConnector,
	receiptWithoutUpdate,
	receiptWithoutWrite,
	webChildren,
	webCreateItems,
	webKeyAccess,
	webSearchByDoi,
	zoteroLocalWriteConfig,
	zoteroWebApiConfig,
} from "./core/zotero-write-runtime.js";
export * from "./evidence-gate.js";
export {
	CONTEXT_EVICTED_TOPIC,
	type FailureCandidateInput,
	type FailureCandidateSink,
	type ResearchExtensionHandle,
	type ResearchExtensionPorts,
	registerResearchExtension,
} from "./extension.js";
export {
	type ExtraSourceDirDiagnostic,
	type ExtraSourceDirReason,
	type ExtraSourceDirsResolution,
	isSensitiveSourcePath,
	resolveExtraSourceDirs,
} from "./extra-source-dirs.js";
export {
	type ApiKeyCredentialReply,
	type ApiKeyCredentialRequest,
	type CredentialEvents,
	type HostApiCredentialService,
	redactSecretsFromText,
	requestHostApiKey,
	stripSensitiveQueryParams,
} from "./host-credentials.js";
export {
	PDF_RENDER_BRAND,
	PDF_RENDER_LIMITS,
	PDF_RENDER_TOPIC,
	type PdfPageRenderReply,
	type PdfPageRenderRequest,
	type RenderedPdfPageImage,
} from "./pdf-page-render.js";
export type {
	ResearchConnectorContext,
	ResearchConnectorDescriptor,
	ResearchConnectorFailure,
	ResearchConnectorHit,
	ResearchConnectorHostAdapter,
	ResearchConnectorHostLoader,
	ResearchConnectorHostOptions,
	ResearchConnectorKind,
	ResearchConnectorSourceReceipt,
	ResearchProjectStorageItem,
	ResearchProjectStoragePort,
	ResearchSearchRequest,
	ResearchSearchResponse,
} from "./research-host.js";
export {
	createResearchConnectorHostLoader,
	createResearchHost,
	type ResearchFileEntry,
	type ResearchHostAdapter,
	type ResearchHostLoader,
	type ResearchHostOperations,
	type ResearchHostPort,
	type ResearchHostRegistry,
	type ResearchResolvedRoot,
	type ResearchRunListInput,
	type ResearchRunListResult,
	type ResearchRunStatusInput,
	type ResearchRunSummary,
	registerResearchHost,
	researchConnectorHostLoader,
	researchHostLoader,
	researchWriteAdapterHostLoader,
} from "./research-host.js";
export { READ_TOPIC, type ResearchReadRequest } from "./research-read-topic.js";
export { RESEARCH_DETAILS_VERSION } from "./tool-meta.js";
export {
	CREDENTIAL_BRAND,
	CREDENTIAL_TOPIC,
	type ZoteroCredentialReply,
	type ZoteroCredentialRequest,
} from "./zotero-credentials.js";
export {
	createZoteroConnectorHost,
	createZoteroHost,
	registerZoteroConnectorHost,
	registerZoteroHost,
	type ZoteroConnectorHostPort,
	type ZoteroHostAdapter,
	type ZoteroHostLoader,
	type ZoteroHostOperations,
	type ZoteroHostPort,
	type ZoteroHostRegistry,
	zoteroHostLoader,
} from "./zotero-host.js";
