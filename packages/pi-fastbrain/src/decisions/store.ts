import { join } from "node:path";
import {
	DEFAULT_DECISION_POINTS,
	type DecisionFallbackReason,
	type DecisionModelEngine,
	type DecisionPointsConfig,
	SAFE_JEV_MODEL_RE,
} from "../contracts.js";
import { JsonStore } from "../json-store.js";
import { droneDir } from "../storage/drone-dir.js";
import type { DecisionUsage } from "./client.js";
import type { DecisionQuestionId, DecisionValue } from "./questions.js";

/** Fixed official TypeSafe System One endpoint, rolling alias, and real-time timeouts. */
export const JEV_OFFICIAL_BASE_URL = "https://api.typesafe.ai/v1/";
export const JEV_MODEL_ALIAS = "jev-latest";
export const JEV_DECISION_TIMEOUT_MS = 4500;
export const JEV_PROBE_TIMEOUT_MS = 6000;
export const LOCAL_LAYA_COLD_START_TIMEOUT_MS = 30_000;
export const LOCAL_LAYA_WARM_TIMEOUT_MS = JEV_DECISION_TIMEOUT_MS;

/** Persisted decision-model settings in decision-model.json (endpoint and timeout are host-fixed). */
export interface StoredDecisionSettings {
	readonly enabled: boolean;
	readonly engine?: DecisionModelEngine;
	readonly localModelDir?: string | null;
	readonly points: DecisionPointsConfig;
	readonly corpusCaptureEnabled: boolean;
	readonly resolvedModel?: string;
	readonly selectedModel?: string;
	readonly availableModels?: readonly string[];
}

/** Off until the user turns it on and stores a key; all 6 research points default to on; corpus capture defaults to off. */
export const DEFAULT_DECISION_SETTINGS: StoredDecisionSettings = {
	enabled: false,
	engine: "typesafe-cloud",
	localModelDir: null,
	points: { ...DEFAULT_DECISION_POINTS },
	corpusCaptureEnabled: false,
};

/** Key slot in the existing credential store (credentials.json, a 0600 plain file any local process can read). */
const DECISION_KEY_SLOT = "drone-decision-model";
/** Newest records kept in the trail. */
export const DECISION_TRAIL_LIMIT = 500;

/** One judgment. Never holds the text that was sent, only its hash and length. */
export interface DecisionRecord {
	readonly t: string;
	readonly question: DecisionQuestionId;
	readonly source: "model" | "fallback";
	readonly engine?: "laya-local" | "hosted-jev";
	readonly reason?: DecisionFallbackReason;
	readonly status?: number;
	readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	readonly rawConfidences?: Readonly<Record<string, number>>;
	readonly latencyMs: number;
	readonly usage?: DecisionUsage;
	readonly sent: { readonly sha256: string; readonly chars: number };
	readonly dropped: number;
	readonly truncated: number;
	/** Scrubbed replacements by kind (see scrub.ts); counts only, never the text. */
	readonly scrubbed: Readonly<Record<string, number>>;
}

type JsonObject = Record<string, unknown>;

function normalizePoints(raw: unknown): DecisionPointsConfig {
	const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
	return {
		catalogClassify: record?.catalogClassify !== false,
		turnRouting: record?.turnRouting !== false,
		routineScreening: record?.routineScreening !== false,
		recallGate: record?.recallGate !== false,
		recallRerank: record?.recallRerank !== false,
		memoryWriteGate: record?.memoryWriteGate !== false,
	};
}

function normalizeSelectedModel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || !SAFE_JEV_MODEL_RE.test(trimmed) || trimmed.toLowerCase() === JEV_MODEL_ALIAS) {
		return undefined;
	}
	return trimmed;
}

function normalizeAvailableModels(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Map<string, string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		const lower = trimmed.toLowerCase();
		if (!trimmed || !SAFE_JEV_MODEL_RE.test(trimmed) || lower === JEV_MODEL_ALIAS || seen.has(lower)) {
			continue;
		}
		seen.set(lower, trimmed);
	}
	return seen.size > 0 ? [...seen.values()] : undefined;
}

function normalizeEngine(raw: unknown): DecisionModelEngine {
	return raw === "laya-local" ? "laya-local" : "typesafe-cloud";
}

function normalizeLocalModelDir(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function normalizeSettings(raw: JsonObject): StoredDecisionSettings {
	const resolvedModel =
		typeof raw.resolvedModel === "string" && raw.resolvedModel.trim() ? raw.resolvedModel.trim() : undefined;
	const selectedModel = normalizeSelectedModel(raw.selectedModel);
	const availableModels = normalizeAvailableModels(raw.availableModels);
	return {
		enabled: raw.mode === "local" || raw.mode === "jev",
		engine:
			raw.mode === "local"
				? "laya-local"
				: raw.mode === "jev"
					? "typesafe-cloud"
					: normalizeEngine(raw.engine),
		localModelDir: normalizeLocalModelDir(raw.localModelDir),
		points: normalizePoints(raw.points),
		corpusCaptureEnabled: raw.corpusCaptureEnabled === true,
		...(resolvedModel ? { resolvedModel } : {}),
		...(selectedModel ? { selectedModel } : {}),
		...(availableModels ? { availableModels } : {}),
	};
}

function serializeSettings(next: StoredDecisionSettings): JsonObject {
	const selectedModel = normalizeSelectedModel(next.selectedModel);
	const availableModels = normalizeAvailableModels(next.availableModels);
	return {
		mode: next.enabled ? (next.engine === "laya-local" ? "local" : "jev") : null,
		engine: normalizeEngine(next.engine),
		localModelDir: normalizeLocalModelDir(next.localModelDir),
		points: normalizePoints(next.points),
		corpusCaptureEnabled: next.corpusCaptureEnabled === true,
		...(next.resolvedModel ? { resolvedModel: next.resolvedModel } : {}),
		...(selectedModel ? { selectedModel } : {}),
		...(availableModels ? { availableModels } : {}),
	};
}

/** Settings file, key slot and trail under one agent directory, resolved on every call. */
export function createDecisionStore(agentDir: () => string) {
	const settings = () =>
		new JsonStore<JsonObject>({
			path: join(droneDir(agentDir()), "decision-model.json"),
			storageId: "agent-decision-model",
			defaultValue: () => ({}),
		});
	const auth = () =>
		new JsonStore<JsonObject>({
			path: join(droneDir(agentDir()), "credentials.json"),
			storageId: "agent-auth",
			defaultValue: () => ({}),
			mode: 0o600,
		});
	const trail = () =>
		new JsonStore<DecisionRecord[]>({
			path: join(droneDir(agentDir()), "decision-trail.json"),
			storageId: "agent-decision-trail",
			defaultValue: () => [],
		});
	return {
		readSettings: async () => normalizeSettings(await settings().read()),
		writeSettings: (next: StoredDecisionSettings) => settings().write(serializeSettings(next)),
		updateSettings: async (
			mutator: (current: StoredDecisionSettings) => StoredDecisionSettings,
		): Promise<StoredDecisionSettings> => {
			const written = await settings().update((raw) => serializeSettings(mutator(normalizeSettings(raw))));
			return normalizeSettings(written);
		},
		/** The key is bound to the origin it was saved for (official TypeSafe endpoint by default). */
		readKey: async (baseUrl = JEV_OFFICIAL_BASE_URL): Promise<string | undefined> => {
			const entry = (await auth().read())[DECISION_KEY_SLOT] as
				| { key?: unknown; origin?: unknown }
				| undefined;
			const bound = entry?.origin === new URL(baseUrl).origin;
			return bound && typeof entry?.key === "string" && entry.key ? entry.key : undefined;
		},
		writeKey: (key: string, baseUrl = JEV_OFFICIAL_BASE_URL) =>
			auth().update((draft) => {
				draft[DECISION_KEY_SLOT] = { type: "api_key", key, origin: new URL(baseUrl).origin };
			}),
		clearKey: () =>
			auth().update((draft) => {
				delete draft[DECISION_KEY_SLOT];
			}),
		append: (record: DecisionRecord) =>
			trail().update((records) => {
				records.push(record);
				records.splice(0, Math.max(0, records.length - DECISION_TRAIL_LIMIT));
			}),
		readTrail: () => trail().read(),
	};
}

export type DecisionStore = ReturnType<typeof createDecisionStore>;

export type KeyEpoch = { value: number };

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}

export async function cacheProbeState(
	store: DecisionStore,
	baseUrl: string,
	patch: { readonly resolvedModel?: string; readonly availableModels?: readonly string[] },
	expectedEpoch: number,
	keyEpoch: KeyEpoch,
): Promise<void> {
	const hasModels = patch.availableModels && patch.availableModels.length > 0;
	if (!patch.resolvedModel && !hasModels) return;
	if (keyEpoch.value !== expectedEpoch) return;
	if ((await store.readKey(baseUrl)) === undefined) return;
	if (keyEpoch.value !== expectedEpoch) return;
	await store.updateSettings((current) => {
		const nextResolved = patch.resolvedModel ?? current.resolvedModel;
		const nextAvailable = hasModels ? patch.availableModels : current.availableModels;
		if (current.resolvedModel === nextResolved && sameStringList(current.availableModels, nextAvailable)) {
			return current;
		}
		return {
			enabled: current.enabled,
			engine: current.engine,
			localModelDir: current.localModelDir,
			points: current.points,
			corpusCaptureEnabled: current.corpusCaptureEnabled,
			...(current.selectedModel ? { selectedModel: current.selectedModel } : {}),
			...(nextResolved ? { resolvedModel: nextResolved } : {}),
			...(nextAvailable?.length ? { availableModels: nextAvailable } : {}),
		};
	});
}
