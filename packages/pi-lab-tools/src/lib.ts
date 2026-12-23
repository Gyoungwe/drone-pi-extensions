/**
 * Pure Node library export (`dist/lib.mjs`, zero `@earendil-works/*` imports, no default export).
 */
export type { BioDbAction, BioDbDetails, BioDbFetch, BioDbSource } from "./bio/databases-data.js";
export {
	BIO_DB_ENDPOINTS,
	enaFileReportUrl,
	enaSearchUrl,
	ensemblIdUrl,
	ensemblLine,
	ensemblReleaseUrl,
	ensemblSequenceUrl,
	ensemblSymbolUrl,
	formatNcbiSummary,
	NCBI_DATABASES,
	ncbiFastaUrl,
	ncbiSearchUrl,
	ncbiSummaryUrl,
	tsvToLines,
	uniprotEntryUrl,
	uniprotSearchUrl,
} from "./bio/databases-data.js";
export type {
	BoldBarcodeRecord,
	DatasetsGenomeReport,
	GbifSpeciesMatch,
	TaxonomyRankEntry,
	TaxonomyRecord,
} from "./bio/databases-evo.js";
export {
	boldDownloadUrl,
	boldQueryUrl,
	DEFAULT_GENOME_ANNOTATION_TYPES,
	datasetsAccessionUrl,
	datasetsDownloadUrl,
	datasetsTaxonUrl,
	EVO_DB_ENDPOINTS,
	formatBoldRecords,
	formatDatasetsReports,
	formatGbifMatch,
	formatTaxonomyReports,
	gbifSpeciesMatchUrl,
	normalizeBoldQuery,
	parseBoldNdjson,
	parseDatasetsReports,
	parseGbifMatch,
	parseTaxonomyReports,
	taxonomyTaxonUrl,
} from "./bio/databases-evo.js";
export type {
	DownloadedFastqRecord,
	OmicsFetchContextLike,
	OmicsFetchDeps,
	OmicsFetchDetails,
	OmicsFetchMode,
} from "./bio/omics-fetch-io.js";
export {
	assertTrustedWorkspace,
	atomicWriteVerified,
	downloadFileWithResume,
	hashFile,
	resolveSafeOutputDir,
	runOmicsFastqFetch,
	runOmicsGenomeFetch,
	runOmicsManifestFetch,
} from "./bio/omics-fetch-io.js";
export type {
	EnaFastqFile,
	EnaRunRecord,
	SamplesheetResolution,
	Strandedness,
	TextFetcher,
} from "./bio/omics-manifest.js";
export {
	buildNfCoreSamplesheetCsv,
	ENA_SAMPLESHEET_FIELDS,
	enaSamplesheetFileReportUrl,
	extractGdsLinkedAccession,
	gdsAccessionSearchUrl,
	isGeoSeriesAccession,
	normalizeEnaFtpUrl,
	parseEnaFileReportJson,
	resolveOmicsSamplesheet,
	STRANDEDNESS_VALUES,
	sanitizeSampleName,
	selectRunFastqPair,
} from "./bio/omics-manifest.js";
export type {
	ComputeTaskBinding,
	ComputeWorkflowSpec,
	RnaseqExecutionPlan,
	RnaseqIntentInput,
	RnaseqJobSpec,
	RnaseqPreflight,
	RnaseqRunConfig,
} from "./compute/catalog.js";
export {
	createRnaseqWorkflowSpec,
	hashWorkflowSpec,
	RNASEQ_COMMIT,
	RNASEQ_CONTAINER,
	RNASEQ_CONTAINER_DIGEST,
	RNASEQ_PIPELINE,
	RNASEQ_REVISION,
	RNASEQ_TEST_PROFILE,
	validateRnaseqConfig,
} from "./compute/catalog.js";
export type {
	BackgroundTaskEvent,
	BackgroundTaskStatus,
	BackgroundTaskSummary,
	ComputeRouteToolDetails,
	EnvManager,
	EnvRecord,
	EnvRegistry,
	ExecutionRoute,
	RemoteCommandVerdict,
	RemotePolicyRequest,
	ResourceRequest,
	ShowImageDetails,
	SshActivityEvent,
	SshHostEntry,
	SshHostsRequest,
	SshProbeSnapshot,
	SshTransferDirection,
	SshTransferErrorCode,
	SshTransferRequest,
	SshTransferResult,
	SshTransferToolDetails,
	TaskRemoteStartHandle,
	TaskRemoteStartRequest,
} from "./contracts.js";
export {
	BIO_DATABASES_NAMESPACE,
	DATA_COMPUTE_NAMESPACE,
	ENV_MANAGER_VALUES,
	FIGURES_PRESENTATION_NAMESPACE,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
	LAB_TOOLS_SSH_ACTIVITY_TOPIC,
	LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	LAB_TOOLS_SSH_UPLOAD_TOPIC,
	LAB_TOOLS_TASK_REMOTE_TOPIC,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	MAX_SSH_COMMAND_BYTES,
	MAX_SSH_TRANSFER_BYTES,
	RUN_ON_CUSTOM_TYPE,
} from "./contracts.js";
export { detectDangerousRemoteCommand } from "./remote-policy.js";
export { parseHostsJson, readSshConfigAliases, resolveRegisteredHost } from "./ssh-config.js";
export {
	parseSshProbeOutput,
	SSH_PROBE_REMOTE_COMMAND,
	sanitizeCommandPreview,
} from "./ssh-probe-parse.js";
export {
	listTaskRecords,
	readTaskOutputPage,
	readTaskRecord,
	sanitizeTaskText,
	sanitizeTaskTitle,
} from "./tasks/store-readonly.js";
