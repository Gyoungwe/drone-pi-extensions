import { type Static, Type } from "typebox";

/** The 6 research decision points powered by Jev, each independently toggleable. */
export const DecisionPointsConfigSchema = Type.Object(
	{
		catalogClassify: Type.Boolean(),
		turnRouting: Type.Boolean(),
		routineScreening: Type.Boolean(),
		recallGate: Type.Boolean(),
		recallRerank: Type.Boolean(),
		memoryWriteGate: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export type DecisionPointsConfig = Static<typeof DecisionPointsConfigSchema>;
export type DecisionPointKey = keyof DecisionPointsConfig;

export const DEFAULT_DECISION_POINTS: DecisionPointsConfig = {
	catalogClassify: true,
	turnRouting: true,
	routineScreening: true,
	recallGate: true,
	recallRerank: true,
	memoryWriteGate: true,
};

/** Safe Jev model identifier (e.g. jev-latest, jev-preview, jev-1.14.0). */
export const SAFE_JEV_MODEL_RE = /^jev-[a-z0-9][a-z0-9._-]{0,60}$/i;
/** Safe decision model identifier: hosted Jev (`jev-*`) or local Laya (`drone-laya-*`, `laya-*`). */
export const SAFE_DECISION_MODEL_RE = /^(?:jev|drone-laya|laya)-[a-z0-9][a-z0-9._-]{0,60}$/i;
const jevModelId = Type.String({ pattern: "^[jJ][eE][vV]-[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$" });
const decisionModelId = Type.String({
	pattern:
		"^(?:[jJ][eE][vV]|[dD][rR][oO][nN][eE]-[lL][aA][yY][aA]|[lL][aA][yY][aA])-[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$",
});

const decisionModelEngine = Type.Union([Type.Literal("typesafe-cloud"), Type.Literal("laya-local")]);

const localLayaModelSource = Type.Union([Type.Literal("builtin-hf"), Type.Literal("custom-local")]);

const localLayaInstallStage = Type.Union([
	Type.Literal("checking"),
	Type.Literal("downloading-runtime"),
	Type.Literal("downloading-model"),
	Type.Literal("verifying"),
	Type.Literal("extracting"),
	Type.Literal("ready"),
]);

const localLayaInstallProgress = Type.Object(
	{
		stage: localLayaInstallStage,
		downloadedBytes: Type.Integer({ minimum: 0 }),
		totalBytes: Type.Integer({ minimum: 0 }),
		file: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
	},
	{ additionalProperties: false },
);

const localLayaRuntimeState = Type.Union([
	Type.Literal("not-installed"),
	Type.Literal("installing"),
	Type.Literal("ready-idle"),
	Type.Literal("running"),
	Type.Literal("error"),
]);

const localLayaStatusView = Type.Object(
	{
		installed: Type.Boolean(),
		runtimeReady: Type.Boolean(),
		platformSupported: Type.Boolean(),
		modelId: Type.Union([Type.String({ minLength: 1, maxLength: 256 }), Type.Null()]),
		modelSource: Type.Union([localLayaModelSource, Type.Null()]),
		modelDir: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]),
		diskBytes: Type.Integer({ minimum: 0 }),
		state: localLayaRuntimeState,
		progress: Type.Optional(localLayaInstallProgress),
		error: Type.Optional(Type.String({ maxLength: 2000 })),
	},
	{ additionalProperties: false },
);

const nullableLocalModelDir = Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]);

/** Decision-model settings the user toggles. Endpoint and timeout are host-fixed. */
const settingsInput = Type.Object(
	{
		enabled: Type.Boolean(),
		engine: Type.Optional(decisionModelEngine),
		localModelDir: Type.Optional(nullableLocalModelDir),
		points: Type.Optional(DecisionPointsConfigSchema),
		selectedModel: Type.Optional(jevModelId),
		corpusCaptureEnabled: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const settingsView = Type.Object(
	{
		enabled: Type.Boolean(),
		engine: Type.Optional(decisionModelEngine),
		localModelDir: Type.Optional(nullableLocalModelDir),
		localLaya: Type.Optional(localLayaStatusView),
		points: DecisionPointsConfigSchema,
		/** Only whether a key is stored; the key itself never leaves the backend. */
		apiKeySet: Type.Boolean(),
		/** Local scrubbed corpus capture opt-in (defaults to false; never sent off-machine). */
		corpusCaptureEnabled: Type.Boolean(),
		/** Concrete Jev model version last observed from the TypeSafe service (e.g. jev-1.14.0). */
		resolvedModel: Type.Optional(Type.String()),
		/** User-chosen Jev model id; omitted or jev-latest follows the latest concrete model. */
		selectedModel: Type.Optional(jevModelId),
		/** Decision model ids cached from the last successful probe (hosted Jev or local Laya). */
		availableModels: Type.Optional(Type.Array(decisionModelId)),
	},
	{ additionalProperties: false },
);

const fallbackReason = Type.Union([
	Type.Literal("disabled"),
	Type.Literal("no-key"),
	Type.Literal("local-not-installed"),
	Type.Literal("network"),
	Type.Literal("timeout"),
	Type.Literal("http-error"),
	Type.Literal("malformed"),
	Type.Literal("low-confidence"),
]);

const connectionResult = Type.Object(
	{
		ok: Type.Boolean(),
		enabled: Type.Boolean(),
		latencyMs: Type.Integer({ minimum: 0 }),
		model: Type.Optional(Type.String()),
		availableModels: Type.Optional(Type.Array(decisionModelId)),
		reason: Type.Optional(fallbackReason),
	},
	{ additionalProperties: false },
);

const corpusExportMode = Type.Union([Type.Literal("all"), Type.Literal("clean-open")]);

const corpusStats = Type.Object(
	{
		total: Type.Integer({ minimum: 0 }),
		withTeacher: Type.Integer({ minimum: 0 }),
		withOutcome: Type.Integer({ minimum: 0 }),
		byQuestion: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
	},
	{ additionalProperties: false },
);

const corpusExportResult = Type.Object(
	{
		canceled: Type.Boolean(),
		path: Type.Optional(Type.String()),
		count: Type.Integer({ minimum: 0 }),
		mode: corpusExportMode,
	},
	{ additionalProperties: false },
);

const corpusClearResult = Type.Object(
	{
		cleared: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);

export type DecisionModelEngine = Static<typeof decisionModelEngine>;
export type LocalLayaModelSource = Static<typeof localLayaModelSource>;
export type LocalLayaInstallStage = Static<typeof localLayaInstallStage>;
export type LocalLayaInstallProgress = Static<typeof localLayaInstallProgress>;
export type LocalLayaRuntimeState = Static<typeof localLayaRuntimeState>;
export type LocalLayaStatusView = Static<typeof localLayaStatusView>;
export type DecisionModelSettingsInput = Static<typeof settingsInput>;
export type DecisionModelSettings = Static<typeof settingsView>;
export type DecisionModelSettingsView = DecisionModelSettings;
export type DecisionFallbackReason = Static<typeof fallbackReason>;
export type DecisionModelConnectionResult = Static<typeof connectionResult>;
export type DecisionCorpusExportMode = Static<typeof corpusExportMode>;
export type DecisionCorpusStats = Static<typeof corpusStats>;
export type DecisionCorpusExportResult = Static<typeof corpusExportResult>;
export type DecisionCorpusClearResult = Static<typeof corpusClearResult>;
export interface DispatchEvent {
	decision: { score: number | null; threshold: number | null };
}
export interface RoutineScreeningInfo {
	source: string;
	engine?: string;
	threshold: number;
	skipped: boolean;
	fallbackReason?: string;
	score?: number;
	confidence?: number;
}
