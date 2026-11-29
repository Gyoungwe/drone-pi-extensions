import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { KnowledgeConfigApi } from "./config.js";
import * as compatibilityConfig from "./config.js";
import type { SessionIdentityContext } from "./extension-helpers.js";
import {
	compatibilityKnowledgeRuntimeHost,
	type KnowledgeRuntimeHost,
	type ProcessEventEmitter,
} from "./runtime-host.js";
import type { SpecialistRequest, SpecialistResult } from "./specialist-model-loop.js";
import type { createKnowledgeUi } from "./ui-state.js";
import * as compatibilityUi from "./ui-state.js";

export type KnowledgeSpecialistConfig = Pick<
	KnowledgeConfigApi,
	"readKnowledgeBinding" | "withKnowledgeBinding"
> &
	Partial<Pick<KnowledgeConfigApi, "knowledgeDirectory">>;

export interface SpecialistSettingsStorage {
	read(): Promise<unknown | null>;
	write(value: unknown, expectedRevision: number): Promise<void>;
}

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
	storage?: SpecialistSettingsStorage,
) {
	const { runtimeSlot } = runtime;
	const { knowledgeDirectory, readKnowledgeBinding, withKnowledgeBinding } = config;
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
	// Without injected storage the config must supply the directory; a missing port throws as before.
	const directory = () => (knowledgeDirectory as KnowledgeConfigApi["knowledgeDirectory"])();
	async function specialistSettings(): Promise<KnowledgeSpecialistSettings> {
		let data: SpecialistSettingsInput = { mode: "automatic", revision: 0 };
		if (storage) {
			const saved = await storage.read();
			// Storage returns what setSpecialistSettings wrote; the checks below validate it.
			if (saved !== null) data = saved as SpecialistSettingsInput;
		} else {
			const dir = directory();
			if (!dir) return { mode: "off", revision: 0, ...SPECIALIST_LIMITS };
			try {
				data = JSON.parse(await readFile(join(dir, "specialists.json"), "utf8"));
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT")
					throw new Error("Knowledge specialist settings cannot be read");
			}
		}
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
	/** Only exposed through desktop human IPC. The model has no settings mutation tool. */
	async function setSpecialistSettings({
		mode,
		revision,
		bindingRevision,
		...requested
	}: SpecialistSettingsInput & { bindingRevision: number }) {
		if (!["automatic", "manual", "off"].includes(mode) || !Number.isSafeInteger(revision))
			throw new Error("Invalid specialist setting request");
		const allowedRequested = new Set([
			"maxRunsPerTurn",
			"maxRunsPerSession",
			"maxToolOperations",
			"concurrency",
			"queueLimit",
			"queueWaitMs",
			"timeoutMs",
			"maxTokensPerTurn",
			"maxTokensPerSession",
			"maxCostPerTurn",
			"maxCostPerSession",
		]);
		for (const key of Object.keys(requested))
			if (!allowedRequested.has(key)) throw new Error(`Unknown specialist setting: ${key}`);
		const operation = state.settingsQueue
			// The previous request already rejects to its own caller. Settling its
			// queue tail permits the next request; new write errors still propagate.
			.catch(() => undefined)
			.then(async () => {
				const binding = await readKnowledgeBinding({ fresh: true });
				if (!binding || binding.revision !== bindingRevision)
					throw new Error("Knowledge binding changed; refresh settings");
				return withKnowledgeBinding(binding, async () => {
					const current = await specialistSettings();
					if (current.revision !== revision) throw new Error("Specialist settings changed; refresh first");
					const data = { ...current, ...requested, mode, revision: revision + 1 };
					const minimums: Partial<Record<SpecialistLimitKey, number>> = {
						maxRunsPerTurn: 1,
						maxRunsPerSession: 1,
						maxToolOperations: 1,
						concurrency: 1,
						queueLimit: 1,
						queueWaitMs: 50,
						timeoutMs: 50,
						maxTokensPerTurn: 1,
						maxTokensPerSession: 1,
					};
					for (const [key, minimum] of Object.entries(minimums) as [SpecialistLimitKey, number][])
						if (data[key] !== undefined && (!Number.isSafeInteger(data[key]) || data[key] < minimum))
							throw new Error("Invalid knowledge specialist settings");
					for (const key of ["maxCostPerTurn", "maxCostPerSession"] as const)
						if (
							data[key] !== undefined &&
							(typeof data[key] !== "number" || !Number.isFinite(data[key]) || data[key] < 0)
						)
							throw new Error("Invalid knowledge specialist settings");
					for (const key of [
						"maxRunsPerTurn",
						"maxRunsPerSession",
						"maxToolOperations",
						"concurrency",
						"queueLimit",
						"queueWaitMs",
						"timeoutMs",
						"maxTokensPerTurn",
						"maxTokensPerSession",
						"maxCostPerTurn",
						"maxCostPerSession",
					] as const)
						data[key] = Math.min(data[key] ?? SPECIALIST_LIMITS[key], SPECIALIST_LIMITS[key]);
					data.mode = mode;
					data.revision = revision + 1;
					if (storage) await storage.write(data, revision);
					else {
						// A null directory throws inside join, as it always has.
						const dir = directory() as string,
							temp = join(dir, `specialists.${randomUUID()}.tmp`);
						await mkdir(dir, { recursive: true, mode: 0o700 });
						try {
							await writeFile(temp, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600 });
							await rename(temp, join(dir, "specialists.json"));
						} finally {
							await unlink(temp).catch((e: NodeJS.ErrnoException) => {
								if (e.code !== "ENOENT") throw e;
							});
						}
					}
					invalidateKnowledgeUi();
					return { ...SPECIALIST_LIMITS, ...data };
				});
			});
		state.settingsQueue = operation;
		return operation;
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
		setSpecialistSettings,
		withSpecialistSlot,
		receiveCompatibilityEvent,
	};
}

/** New owners keep function-valued specialist registrations inside their registry. */
export function createKnowledgeSpecialistHost(
	runtime: KnowledgeRuntimeHost,
	config: KnowledgeSpecialistConfig,
	ui: Pick<ReturnType<typeof createKnowledgeUi>, "invalidateKnowledgeUi">,
	storage?: SpecialistSettingsStorage,
) {
	return createKnowledgeSpecialistHostApi(runtime, config, ui, null, storage);
}

// pi-knowledge 0.2 compatibility only. Delete when native/Desktop composition
// shares one explicit 0.3 owner and no host consumer imports these facades.
const compatibilityKnowledgeSpecialists = createKnowledgeSpecialistHostApi(
	compatibilityKnowledgeRuntimeHost,
	compatibilityConfig,
	compatibilityUi,
	compatibilityKnowledgeRuntimeHost.emitProcessEvent,
);
process.on("drone:knowledge-specialist-host/v1", compatibilityKnowledgeSpecialists.receiveCompatibilityEvent);
export const {
	SPECIALIST_LIMITS,
	contextSessionId,
	specialistQueueSnapshot,
	registerKnowledgeSpecialistHost,
	knowledgeSpecialistHost,
	specialistSettings,
	setSpecialistSettings,
	withSpecialistSlot,
} = compatibilityKnowledgeSpecialists;
