import { createDecisionPoint } from "./decisions/decision-point.js";
import { createLocalLayaRuntime } from "./decisions/local-laya-runtime.js";
import { createRoutineScreen } from "./decisions/routine-screening.js";
import type { TeacherModelRunner } from "./decisions/teacher-judge.js";
import { createLocalEmbeddingService } from "./embeddings/local-embed-service.js";

export {
	type CalibrationComparison,
	type CalibrationReport,
	type CalibrationSample,
	compareCalibrationReports,
} from "./decisions/calibration.js";
export {
	LocalEmbedBridge,
	type LocalEmbedBridgeConfig,
	type LocalEmbedBridgeState,
	type LocalEmbedEndpoint,
	resolveEmbedWorkerScriptPath,
} from "./embeddings/local-embed-bridge.js";
export {
	createLocalEmbedInstaller,
	type LocalEmbeddingStatusView,
	type LocalEmbedInstallerOptions,
	type LocalEmbedInstallerPort,
	type LocalEmbedRuntimeState,
} from "./embeddings/local-embed-installer.js";
export {
	applyEmbeddingRolePrefix,
	assertQuantizedOnnxFile,
	BGE_SMALL_ZH_MANIFEST,
	buildEmbedDownloadUrls,
	collectHostNetworkEnv,
	LOCAL_EMBED_ALIAS,
	LOCAL_EMBED_DEFAULT_MODEL_ID,
	LOCAL_EMBED_MANIFESTS,
	type LocalEmbeddingRole,
	type LocalEmbedFileSpec,
	type LocalEmbedModelManifest,
	MULTILINGUAL_E5_SMALL_MANIFEST,
	resolveLocalEmbedManifest,
	validateLocalEmbedModelDir,
} from "./embeddings/local-embed-manifest.js";
export {
	LocalEmbedCoordinator,
	type LocalEmbedDiagnostics,
	LruVectorCache,
} from "./embeddings/local-embed-queue.js";
export {
	createLocalEmbeddingService,
	type LocalEmbeddingResult,
	type LocalEmbeddingService,
	type LocalEmbeddingServiceOptions,
	type LocalEmbedRunner,
	type LocalEmbedTextsOptions,
} from "./embeddings/local-embed-service.js";

export function openService(agentDir: () => string, teacherRunner?: TeacherModelRunner) {
	const localLaya = createLocalLayaRuntime({ agentDir });
	const localEmbedding = createLocalEmbeddingService({ agentDir });
	const decisionModel = createDecisionPoint({ agentDir, localLaya, teacherRunner });
	return { decisionModel, localLaya, localEmbedding, screen: createRoutineScreen(decisionModel) };
}
