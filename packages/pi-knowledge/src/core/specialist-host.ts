import type { KnowledgeConfigApi } from "./config.js";
import type { SessionIdentityContext } from "./extension-helpers.js";
import type { KnowledgeRuntimeHost, ProcessEventEmitter } from "./runtime-host.js";
import type { SpecialistRequest, SpecialistResult } from "./specialist-model-loop.js";
import type { createKnowledgeUi } from "./ui-state.js";

export type KnowledgeSpecialistConfig = Pick<
	KnowledgeConfigApi,
	"readKnowledgeBinding" | "withKnowledgeBinding" | "settings"
>;

/** A session's child runner; specialists.ts still validates the handoff it returns. */
export type KnowledgeSpecialistRun = (request: SpecialistRequest) => Promise<SpecialistResult>;
type SpecialistMode = "automatic" | "manual" | "off";
type SpecialistLimitKey =
	| "maxRunsPerTurn"
	| "maxRunsPerSession"
	| "maxToolOperations"
	| "concurrency"
	| "maxConcurrency"
	| "queueLimit"
	| "queueWaitMs"
	| "timeoutMs"
	| "maxTokensPerTurn"
	| "maxTokensPerSession"
	| "maxCostPerTurn"
	| "maxCostPerSession";
/** Stored or requested settings: every field is validated before it is trusted. */
type SpecialistSettingsInput = { mode: SpecialistMode; revision: number } & Partial<
	Record<SpecialistLimitKey, number>
>;
export type KnowledgeSpecialistSettings = Record<SpecialistLimitKey, number> & {
	mode: SpecialistMode;
	revision: number;
};
interface SpecialistHostState {
	hosts: Map<string | null, KnowledgeSpecialistRun>;
	active: number;
	queue: { resolve(): void; reject(): void }[];
	settingsQueue: Promise<unknown>;
	disposed: boolean;
	dispose(): void;
}

/** Explicit owner; constructing this API never installs a process listener. */
function createKnowledgeSpecialistHostApi(
	runtime: KnowledgeRuntimeHost,
	config: KnowledgeSpecialistConfig,
	ui: Pick<ReturnType<typeof createKnowledgeUi>, "invalidateKnowledgeUi">,
	emitLegacyPeerEvent: ProcessEventEmitter | null,
) {
	const { runtimeSlot } = runtime;
	const { readKnowledgeBinding, withKnowledgeBinding } = config;
	const { invalidateKnowledgeUi } = ui;
	const state = runtimeSlot<SpecialistHostState>("knowledge", "specialists", () => ({
		hosts: new Map(),
		active: 0,
		queue: [],
		settingsQueue: Promise.resolve(),
		disposed: false,
		dispose() {
			this.disposed = true;
			this.hosts.clear();
			for (const item of this.queue.splice(0)) item.reject();
		},
	}));
	const HOST_EVENT = "drone:knowledge-specialist-host/v1";
	const hostModule = {};
	function receiveCompatibilityEvent(
		payload: { origin?: unknown; id?: unknown; action?: string; run?: KnowledgeSpecialistRun } | null,
	) {
		if (!payload || payload.origin === hostModule || typeof payload.id !== "string") return;
		if (payload.action === "register" && typeof payload.run === "function")
			state.hosts.set(payload.id, payload.run);
		if (payload.action === "unregister" && state.hosts.get(payload.id) === payload.run)
			state.hosts.delete(payload.id);
	}
	const SPECIALIST_LIMITS = Object.freeze({
		maxRunsPerTurn: 4,
		maxRunsPerSession: 20,
		maxToolOperations: 80,
		concurrency: 2,
		maxConcurrency: 4,
		queueLimit: 8,
		queueWaitMs: 15000,
		timeoutMs: 120000,
		maxTokensPerTurn: 24000,
		maxTokensPerSession: 120000,
		maxCostPerTurn: 1,
		maxCostPerSession: 5,
	});
	const contextSessionId = (ctx: SessionIdentityContext | null | undefined) =>
		ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || null;
	const specialistQueueSnapshot = () => ({ active: state.active, queueLength: state.queue.length });
	function registerKnowledgeSpecialistHost(id: string | null | undefined, run: KnowledgeSpecialistRun) {
		if (!id || typeof run !== "function") throw new Error("A specialist host requires a session identity");
		if (state.disposed) throw new Error("Knowledge specialist runtime has been disposed");
		state.hosts.set(id, run);
		emitLegacyPeerEvent?.(HOST_EVENT, { action: "register", id, run, origin: hostModule });
		return () => {
			if (state.hosts.get(id) === run) state.hosts.delete(id);
			emitLegacyPeerEvent?.(HOST_EVENT, { action: "unregister", id, run, origin: hostModule });
		};
	}
	function knowledgeSpecialistHost(ctx: SessionIdentityContext | null | undefined) {
		const id = contextSessionId(ctx);
		return state.hosts.get(id);
	}
	/** `pi-knowledge.specialists` ({ mode, limits }); absent means automatic with the default limits. */
	async function specialistSettings(): Promise<KnowledgeSpecialistSettings> {
		const configured = config.settings().specialists;
		if (
			configured !== undefined &&
			(typeof configured !== "object" || configured === null || Array.isArray(configured))
		)
			throw new Error("pi-knowledge.specialists must be an object");
		const data = {
			mode: "automatic",
			...(configured as object | undefined),
			revision: 0,
		} as SpecialistSettingsInput;
		if (
			!["automatic", "manual", "off"].includes(data.mode) ||
			!Number.isSafeInteger(data.revision) ||
			data.revision < 0
		)
			throw new Error("Invalid knowledge specialist settings");
		const integerLimits: Partial<Record<SpecialistLimitKey, [number, number]>> = {
			maxRunsPerTurn: [1, SPECIALIST_LIMITS.maxRunsPerTurn],
			maxRunsPerSession: [1, SPECIALIST_LIMITS.maxRunsPerSession],
			maxToolOperations: [1, SPECIALIST_LIMITS.maxToolOperations],
			concurrency: [1, SPECIALIST_LIMITS.maxConcurrency],
			queueLimit: [1, SPECIALIST_LIMITS.queueLimit],
			queueWaitMs: [50, SPECIALIST_LIMITS.queueWaitMs],
			timeoutMs: [50, SPECIALIST_LIMITS.timeoutMs],
			maxTokensPerTurn: [1, SPECIALIST_LIMITS.maxTokensPerTurn],
			maxTokensPerSession: [1, SPECIALIST_LIMITS.maxTokensPerSession],
		};
		const integerEntries = Object.entries(integerLimits) as [SpecialistLimitKey, [number, number]][];
		for (const [key, [min]] of integerEntries)
			if (data[key] !== undefined && (!Number.isSafeInteger(data[key]) || data[key] < min))
				throw new Error("Invalid knowledge specialist settings");
		const costLimits: Partial<Record<SpecialistLimitKey, number>> = {
			maxCostPerTurn: SPECIALIST_LIMITS.maxCostPerTurn,
			maxCostPerSession: SPECIALIST_LIMITS.maxCostPerSession,
		};
		const costEntries = Object.entries(costLimits) as [SpecialistLimitKey, number][];
		for (const [key] of costEntries)
			if (
				data[key] !== undefined &&
				(typeof data[key] !== "number" || !Number.isFinite(data[key]) || data[key] < 0)
			)
				throw new Error("Invalid knowledge specialist settings");
		const bounded: Partial<Record<SpecialistLimitKey, number>> = {};
		for (const [key, [min, max]] of integerEntries)
			bounded[key] = Math.min(max, Math.max(min, data[key] ?? SPECIALIST_LIMITS[key]));
		for (const [key, max] of costEntries)
			bounded[key] = Math.min(max, Math.max(0, data[key] ?? SPECIALIST_LIMITS[key]));
		return { ...SPECIALIST_LIMITS, ...bounded, mode: data.mode, revision: data.revision };
	}
	async function withSpecialistSlot<T>(
		signal: AbortSignal | undefined,
		work: () => Promise<T>,
		options: { concurrency?: number; queueLimit?: number; queueWaitMs?: number } = {},
	) {
		signal?.throwIfAborted();
		if (state.disposed) throw new Error("Knowledge specialist runtime has been disposed");
		const bounded = (value: number | undefined, fallback: number, max: number) =>
			value !== undefined && Number.isSafeInteger(value) ? Math.min(max, Math.max(1, value)) : fallback;
		const concurrency = bounded(
			options.concurrency,
			SPECIALIST_LIMITS.concurrency,
			SPECIALIST_LIMITS.maxConcurrency,
		);
		const queueLimit = bounded(
			options.queueLimit,
			SPECIALIST_LIMITS.queueLimit,
			SPECIALIST_LIMITS.queueLimit,
		);
		const queueWaitMs = bounded(
			options.queueWaitMs,
			SPECIALIST_LIMITS.queueWaitMs,
			SPECIALIST_LIMITS.queueWaitMs,
		);
		if (state.active >= concurrency) {
			if (state.queue.length >= queueLimit) throw new Error("Knowledge specialist queue is full");
			await new Promise<void>((resolve, reject) => {
				let settled = false;
				const item = {
					resolve: () => {
						if (settled) return;
						settled = true;
						signal?.removeEventListener("abort", abort);
						clearTimeout(timer);
						resolve();
					},
					reject: () => {
						if (settled) return;
						settled = true;
						signal?.removeEventListener("abort", abort);
						clearTimeout(timer);
						reject(new Error("Knowledge specialist runtime has been disposed"));
					},
				};
				const abort = () => {
					if (settled) return;
					settled = true;
					const at = state.queue.indexOf(item);
					if (at >= 0) state.queue.splice(at, 1);
					clearTimeout(timer);
					signal?.removeEventListener("abort", abort);
					reject(new Error("Knowledge specialist cancelled while queued"));
				};
				const timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					const at = state.queue.indexOf(item);
					if (at >= 0) state.queue.splice(at, 1);
					signal?.removeEventListener("abort", abort);
					reject(new Error("Knowledge specialist queue wait deadline exceeded"));
				}, queueWaitMs);
				state.queue.push(item);
				signal?.addEventListener("abort", abort, { once: true });
			});
		} else state.active++;
		try {
			signal?.throwIfAborted();
			return await work();
		} finally {
			if (state.queue.length) state.queue.shift()?.resolve();
			else state.active--;
		}
	}
	return {
		dispose: () => state.dispose(),
		SPECIALIST_LIMITS,
		contextSessionId,
		specialistQueueSnapshot,
		registerKnowledgeSpecialistHost,
		knowledgeSpecialistHost,
		specialistSettings,
		withSpecialistSlot,
		receiveCompatibilityEvent,
	};
}

/** New owners keep function-valued specialist registrations inside their registry. */
export function createKnowledgeSpecialistHost(
	runtime: KnowledgeRuntimeHost,
	config: KnowledgeSpecialistConfig,
	ui: Pick<ReturnType<typeof createKnowledgeUi>, "invalidateKnowledgeUi">,
) {
	return createKnowledgeSpecialistHostApi(runtime, config, ui, null);
}
