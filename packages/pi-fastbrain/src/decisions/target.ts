import {
	type DecisionModelConnectionResult,
	type DecisionModelSettings,
	type LocalLayaStatusView,
	SAFE_DECISION_MODEL_RE,
} from "../contracts.js";
import type { DecisionEndpoint } from "./client.js";
import {
	type DecisionStore,
	JEV_DECISION_TIMEOUT_MS,
	JEV_MODEL_ALIAS,
	LOCAL_LAYA_COLD_START_TIMEOUT_MS,
	LOCAL_LAYA_WARM_TIMEOUT_MS,
	type StoredDecisionSettings,
} from "./store.js";

type LocalLayaConnectionResult = DecisionModelConnectionResult & { message?: string };
export interface LocalLayaRuntime {
	getWorkerPid(): number | null;
	getStatus(): Promise<LocalLayaStatusView>;
	testConnection(enabled?: boolean): Promise<LocalLayaConnectionResult>;
	resolveActiveEndpoint(): Promise<{ baseUrl: string; apiKey: string; modelId: string } | null>;
}
/** Strips non-contract fields so results strictly satisfy DecisionModelContract's TypeBox schema. */
export function sanitizeLocalConnectionResult(
	result: LocalLayaConnectionResult,
): DecisionModelConnectionResult {
	const safeModels = result.availableModels?.filter((id) => SAFE_DECISION_MODEL_RE.test(id));
	return {
		ok: result.ok,
		enabled: result.enabled,
		latencyMs: Math.max(0, Math.round(result.latencyMs)),
		...(result.model ? { model: result.model } : {}),
		...(safeModels && safeModels.length > 0 ? { availableModels: safeModels } : {}),
		...(result.reason ? { reason: result.reason } : {}),
	};
}

/** Connection test for the `laya-local` engine; strictly contract-shaped for IPC. */
export async function testLocalDecisionEngine(
	localLaya: LocalLayaRuntime | undefined,
	enabled: boolean,
): Promise<DecisionModelConnectionResult> {
	if (!localLaya) return { ok: false, enabled, latencyMs: 0, reason: "disabled" };
	return sanitizeLocalConnectionResult(await localLaya.testConnection(enabled));
}

export interface ResolvedDecisionTarget {
	readonly endpoint: DecisionEndpoint;
	readonly activeModel: string;
	readonly isLocal: boolean;
}

/** Builds the public DecisionModelSettings view with optional Local Laya status merged in. */
export async function buildDecisionSettingsView(
	store: DecisionStore,
	baseUrl: string,
	localLaya?: LocalLayaRuntime,
): Promise<DecisionModelSettings> {
	const settings = await store.readSettings();
	const localStatus = localLaya ? await localLaya.getStatus() : undefined;
	return {
		enabled: settings.enabled,
		engine: settings.engine ?? "typesafe-cloud",
		localModelDir: settings.localModelDir ?? null,
		...(localStatus ? { localLaya: localStatus } : {}),
		points: settings.points,
		apiKeySet: (await store.readKey(baseUrl)) !== undefined,
		corpusCaptureEnabled: settings.corpusCaptureEnabled,
		...(settings.resolvedModel ? { resolvedModel: settings.resolvedModel } : {}),
		...(settings.selectedModel ? { selectedModel: settings.selectedModel } : {}),
		...(settings.availableModels?.length ? { availableModels: [...settings.availableModels] } : {}),
	};
}

/** Resolves either the Local Laya loopback endpoint (no API key) or the TypeSafe cloud endpoint. */
export async function resolveDecisionTarget(params: {
	readonly settings: StoredDecisionSettings;
	readonly store: DecisionStore;
	readonly baseUrl: string;
	readonly timeoutMs?: number;
	readonly fetch?: typeof fetch;
	readonly localLaya?: LocalLayaRuntime;
}): Promise<ResolvedDecisionTarget | null> {
	const timeoutMs = params.timeoutMs ?? JEV_DECISION_TIMEOUT_MS;
	if (params.settings.engine === "laya-local") {
		const ep = await params.localLaya?.resolveActiveEndpoint();
		if (!ep) return null;
		const isWarm = params.localLaya?.getWorkerPid() !== null;
		const localTimeoutMs =
			params.timeoutMs ?? (isWarm ? LOCAL_LAYA_WARM_TIMEOUT_MS : LOCAL_LAYA_COLD_START_TIMEOUT_MS);
		return {
			endpoint: {
				baseUrl: ep.baseUrl,
				model: ep.modelId,
				apiKey: ep.apiKey,
				timeoutMs: localTimeoutMs,
				fetch: params.fetch,
			},
			activeModel: ep.modelId,
			isLocal: true,
		};
	}
	const apiKey = await params.store.readKey(params.baseUrl);
	if (!apiKey) return null;
	const activeModel = params.settings.selectedModel ?? JEV_MODEL_ALIAS;
	return {
		endpoint: {
			baseUrl: params.baseUrl,
			model: activeModel,
			apiKey,
			timeoutMs,
			fetch: params.fetch,
		},
		activeModel,
		isLocal: false,
	};
}
