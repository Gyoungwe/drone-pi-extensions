import { randomUUID } from "node:crypto";
import type {
	DecisionCorpusClearResult,
	DecisionCorpusExportMode,
	DecisionCorpusExportResult,
	DecisionCorpusStats,
	DecisionFallbackReason,
	DecisionModelConnectionResult,
	DecisionModelSettings,
	DecisionModelSettingsInput,
} from "../contracts.js";
import { appendJudgeTrail, createDecisionBreaker, type DecisionBreaker } from "./breaker.js";
import { askDecisionModel, type ModelOutcome, probeDecisionModel } from "./client.js";
import { type CorpusOutcome, createDecisionCorpusStore, type DecisionCorpusStore } from "./corpus-store.js";
import { decisionEgress } from "./egress.js";
import {
	DECISION_QUESTIONS,
	type DecisionDefaults,
	type DecisionQuestionId,
	type DecisionValue,
} from "./questions.js";
import { isDecisionQuestionEnabled } from "./recall-points.js";
import {
	cacheProbeState,
	createDecisionStore,
	type DecisionRecord,
	type DecisionStore,
	JEV_MODEL_ALIAS,
	JEV_OFFICIAL_BASE_URL,
	JEV_PROBE_TIMEOUT_MS,
	type KeyEpoch,
} from "./store.js";
import {
	buildDecisionSettingsView,
	type LocalLayaRuntime,
	resolveDecisionTarget,
	testLocalDecisionEngine,
} from "./target.js";
import {
	captureCorpusAndScheduleTeacher,
	type ExternalDecisionRecord,
	recordBehaviorOutcome,
	recordExternalCorpusEntry,
	type TeacherModelRunner,
} from "./teacher-judge.js";

export interface DecisionRequest {
	readonly question: DecisionQuestionId;
	/** Candidate fields; only those the question declares are sent (see egress.ts). */
	readonly input: Readonly<Record<string, unknown>>;
	/** Values the fallback may use; never sent. */
	readonly defaults?: DecisionDefaults;
}

/** A model answer carries its confidence; a fallback answer is a rule and has none. */
export interface DecisionAnswer {
	readonly value: DecisionValue;
	readonly confidence: number | null;
}

export interface Decision {
	readonly traceId?: string;
	readonly question: DecisionQuestionId;
	readonly source: "model" | "fallback";
	readonly engine?: "laya-local" | "hosted-jev";
	readonly reason?: DecisionFallbackReason;
	readonly verdicts: Readonly<Record<string, DecisionAnswer>>;
}

export interface DecisionModelServicePort {
	getSettings(): Promise<DecisionModelSettings>;
	saveSettings(input: DecisionModelSettingsInput): Promise<DecisionModelSettings>;
	setApiKey(key: string): Promise<DecisionModelSettings>;
	clearApiKey(): Promise<DecisionModelSettings>;
	testConnection(): Promise<DecisionModelConnectionResult>;
	getCorpusStats(): Promise<DecisionCorpusStats>;
	exportCorpus(mode: DecisionCorpusExportMode, destPath: string): Promise<DecisionCorpusExportResult>;
	clearCorpus(): Promise<DecisionCorpusClearResult>;
}

export interface DecisionPoint extends DecisionModelServicePort {
	decide(request: DecisionRequest): Promise<Decision>;
	recordExternalDecision(record: ExternalDecisionRecord): Promise<boolean>;
	recordOutcome(
		question: DecisionQuestionId,
		traceId: string,
		outcome: Omit<CorpusOutcome, "licenseTier">,
	): Promise<boolean>;
}

export interface DecisionPointDeps {
	readonly agentDir: () => string;
	/** Injected in tests/calibration only; never exposed to IPC. */
	readonly baseUrl?: string;
	readonly timeoutMs?: number;
	/** Injected in tests to keep every request on the loopback interface. */
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
	/** Optional async teacher model runner (reuses active/default main model, never blocks hot path). */
	readonly teacherRunner?: TeacherModelRunner;
	/** Injectable RNG for deterministic 10% shadow sampling in tests. */
	readonly teacherRng?: () => number;
	/** Optional unified Local Laya ONNX runtime for offline local decisions. */
	readonly localLaya?: LocalLayaRuntime;
}

type Breaker = DecisionBreaker;

function fallbackDecision(request: DecisionRequest, reason: DecisionFallbackReason): Decision {
	const values = DECISION_QUESTIONS[request.question].fallback(request.defaults ?? {});
	const verdicts = Object.fromEntries(
		Object.entries(values).map(([id, value]) => [id, { value, confidence: null }]),
	);
	return { question: request.question, source: "fallback", reason, verdicts };
}

function modelDecision(
	request: DecisionRequest,
	outcome: ModelOutcome | undefined,
	engine?: string,
): Decision {
	if (!outcome) return fallbackDecision(request, engine === "laya-local" ? "local-not-installed" : "no-key");
	if (!outcome.ok) return fallbackDecision(request, outcome.reason);
	const threshold = DECISION_QUESTIONS[request.question].threshold;
	if (Object.values(outcome.verdicts).some((v) => v.confidence < threshold))
		return fallbackDecision(request, "low-confidence");
	return { question: request.question, source: "model", verdicts: outcome.verdicts };
}

function compactVerdicts(decision: Decision): DecisionRecord["verdicts"] {
	return Object.fromEntries(
		Object.entries(decision.verdicts).map(([id, v]) => [id, [v.value, v.confidence] as const]),
	);
}

const resolveBaseUrl = (deps: DecisionPointDeps) => deps.baseUrl ?? JEV_OFFICIAL_BASE_URL;

/** Judge one request: egress, model call or fallback, then one trail record. `force` ignores the off switch. */
async function judge(
	deps: DecisionPointDeps,
	store: DecisionStore,
	corpus: DecisionCorpusStore,
	breaker: Breaker,
	keyEpoch: KeyEpoch,
	request: DecisionRequest,
	force: boolean,
): Promise<{ decision: Decision; latencyMs: number; resolvedModel?: string }> {
	const settings = await store.readSettings();
	if ((!settings.enabled || !isDecisionQuestionEnabled(settings.points, request.question)) && !force) {
		return { decision: fallbackDecision(request, "disabled"), latencyMs: 0 };
	}
	const now = deps.now ?? Date.now;
	const egress = decisionEgress(request.question, request.input);
	const started = now();
	const baseUrl = resolveBaseUrl(deps);
	const epoch = keyEpoch.value;
	const target = await resolveDecisionTarget({
		settings,
		store,
		baseUrl,
		timeoutMs: deps.timeoutMs,
		fetch: deps.fetch,
		localLaya: deps.localLaya,
	});
	const activeModel = target?.activeModel ?? settings.selectedModel ?? JEV_MODEL_ALIAS;
	const paused = force ? undefined : breaker.paused(settings.engine);
	const outcome: ModelOutcome | undefined = target
		? (paused ??
			(await askDecisionModel(target.endpoint, DECISION_QUESTIONS[request.question], egress.context)))
		: undefined;
	if (outcome && outcome !== paused) breaker.record(outcome, settings.engine);
	const resolvedModel = outcome?.ok ? outcome.resolvedModel : undefined;
	if (resolvedModel && !settings.selectedModel && !target?.isLocal) {
		await cacheProbeState(store, baseUrl, { resolvedModel }, epoch, keyEpoch);
	}
	const traceId = randomUUID();
	const engine = settings.engine === "laya-local" ? ("laya-local" as const) : ("hosted-jev" as const);
	const decision: Decision = { ...modelDecision(request, outcome, settings.engine), engine, traceId };
	const latencyMs = Math.max(0, Math.round(now() - started));
	const startedIso = new Date(started).toISOString();
	const verdicts = compactVerdicts(decision);
	await appendJudgeTrail(store, {
		startedIso,
		request,
		decision,
		engine,
		outcome,
		verdicts,
		latencyMs,
		egress,
	});
	if (settings.corpusCaptureEnabled && !force) {
		const confs = outcome?.ok ? Object.values(outcome.verdicts).map((v) => v.confidence) : [];
		await captureCorpusAndScheduleTeacher({
			store: corpus,
			traceId,
			startedIso,
			question: request.question,
			input: request.input,
			decision,
			modelLabel: resolvedModel ?? activeModel,
			verdicts,
			rawMinConfidence: confs.length > 0 ? Math.min(...confs) : undefined,
			teacherRunner: deps.teacherRunner,
			teacherRng: deps.teacherRng,
		});
	}
	return { decision, latencyMs, resolvedModel };
}

async function runConnectionTest(
	deps: DecisionPointDeps,
	store: DecisionStore,
	corpus: DecisionCorpusStore,
	breaker: Breaker,
	keyEpoch: KeyEpoch,
): Promise<DecisionModelConnectionResult> {
	const baseUrl = resolveBaseUrl(deps);
	const epoch = keyEpoch.value;
	const settings = await store.readSettings();
	const apiKey = await store.readKey(baseUrl);
	if (!apiKey) return { ok: false, enabled: settings.enabled, latencyMs: 0, reason: "no-key" };
	const now = deps.now ?? Date.now;
	const started = now();
	const activeModel = settings.selectedModel ?? JEV_MODEL_ALIAS;
	const probe = await probeDecisionModel({
		baseUrl,
		model: activeModel,
		apiKey,
		timeoutMs: deps.timeoutMs ?? JEV_PROBE_TIMEOUT_MS,
		fetch: deps.fetch,
	});
	if (probe.ok) {
		await cacheProbeState(
			store,
			baseUrl,
			{ resolvedModel: probe.resolvedModel, availableModels: probe.availableModels },
			epoch,
			keyEpoch,
		);
		const latest = await store.readSettings();
		const sameEpoch = keyEpoch.value === epoch;
		const model = sameEpoch
			? (latest.selectedModel ?? probe.resolvedModel ?? latest.resolvedModel)
			: undefined;
		const availableModels = sameEpoch && probe.availableModels.length > 0 ? probe.availableModels : undefined;
		return {
			ok: true,
			enabled: latest.enabled,
			latencyMs: Math.max(0, Math.round(now() - started)),
			...(model ? { model } : {}),
			...(availableModels ? { availableModels } : {}),
		};
	}
	if (!probe.unsupported) {
		const latest = await store.readSettings();
		return {
			ok: false,
			enabled: latest.enabled,
			latencyMs: Math.max(0, Math.round(now() - started)),
			reason: probe.reason,
		};
	}
	const fallbackProbe = { question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } } as const;
	const { decision, latencyMs, resolvedModel } = await judge(
		deps,
		store,
		corpus,
		breaker,
		keyEpoch,
		fallbackProbe,
		true,
	);
	const latest = await store.readSettings();
	const ok = decision.source === "model" || decision.reason === "low-confidence";
	const model =
		keyEpoch.value === epoch ? (latest.selectedModel ?? resolvedModel ?? latest.resolvedModel) : undefined;
	return {
		ok,
		enabled: latest.enabled,
		latencyMs,
		...(ok && model ? { model } : {}),
		...(ok ? {} : { reason: decision.reason }),
	};
}

import { applySettingsSave } from "./settings.js";
export function createDecisionPoint(deps: DecisionPointDeps): DecisionPoint {
	const store = createDecisionStore(deps.agentDir);
	const corpus = createDecisionCorpusStore(deps.agentDir);
	const breaker = createDecisionBreaker(deps.now ?? Date.now);
	const keyEpoch: KeyEpoch = { value: 0 };
	const baseUrl = resolveBaseUrl(deps);
	const view = () => buildDecisionSettingsView(store, baseUrl, deps.localLaya);
	const resetProbeCache = () =>
		store.updateSettings((current) => ({
			enabled: current.enabled,
			engine: current.engine,
			localModelDir: current.localModelDir,
			points: current.points,
			corpusCaptureEnabled: current.corpusCaptureEnabled,
			...(current.selectedModel ? { selectedModel: current.selectedModel } : {}),
		}));
	return {
		decide: async (request) => (await judge(deps, store, corpus, breaker, keyEpoch, request, false)).decision,
		recordExternalDecision: (record) =>
			recordExternalCorpusEntry({
				store,
				corpus,
				record,
				now: deps.now,
				teacherRunner: deps.teacherRunner,
				teacherRng: deps.teacherRng,
			}),
		recordOutcome: (question, traceId, outcome) => recordBehaviorOutcome(corpus, question, traceId, outcome),
		getCorpusStats: () => corpus.getStats(),
		exportCorpus: (mode, destPath) => corpus.exportToFile(mode, destPath),
		clearCorpus: () => corpus.clear(),
		getSettings: view,
		saveSettings: async (input) => {
			await applySettingsSave(store, input);
			return view();
		},
		setApiKey: async (key) => {
			const trimmed = key.trim();
			if (!trimmed) throw new Error("Decision model API key cannot be empty");
			keyEpoch.value += 1;
			await store.writeKey(trimmed, baseUrl);
			await resetProbeCache();
			return view();
		},
		clearApiKey: async () => {
			keyEpoch.value += 1;
			await store.clearKey();
			await resetProbeCache();
			return view();
		},
		testConnection: async () => {
			const settings = await store.readSettings();
			if (settings.engine === "laya-local") return testLocalDecisionEngine(deps.localLaya, settings.enabled);
			return runConnectionTest(deps, store, corpus, breaker, keyEpoch);
		},
	};
}
