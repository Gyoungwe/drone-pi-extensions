import { join } from "node:path";
import {
	LocalEmbedBridge,
	type LocalEmbedBridgeConfig,
	type LocalEmbedEndpoint,
} from "./local-embed-bridge.js";
import {
	createLocalEmbedInstaller,
	type LocalEmbeddingStatusView,
	type LocalEmbedInstallerOptions,
} from "./local-embed-installer.js";
import {
	applyEmbeddingRolePrefix,
	type LocalEmbeddingRole,
	type LocalEmbedModelManifest,
	resolveLocalEmbedManifest,
} from "./local-embed-manifest.js";
import {
	isTimeoutError,
	LocalEmbedCoordinator,
	type LocalEmbedDiagnostics,
	normalizeCacheText,
} from "./local-embed-queue.js";

const DEFAULT_CACHE_CAPACITY = 256;

export interface LocalEmbedRunner {
	embed(
		texts: readonly string[],
		options?: { readonly signal?: AbortSignal },
	): Promise<{ vectors: number[][]; dimension: number }>;
	dispose?(): Promise<void>;
}

export interface LocalEmbeddingServiceOptions {
	readonly agentDir: () => string;
	readonly rootDir?: string;
	readonly sharedRuntimeDir?: string;
	readonly modelId?: string;
	readonly manifest?: LocalEmbedModelManifest;
	readonly cacheCapacity?: number;
	readonly idleTimeoutMs?: number;
	readonly defaultTimeoutMs?: number;
	readonly autoInstall?: boolean;
	readonly installerOptions?: Omit<LocalEmbedInstallerOptions, "agentDir" | "rootDir" | "manifest">;
	readonly bridgeOverrides?: Partial<LocalEmbedBridgeConfig>;
	/** Optional custom runner/extractor for deterministic offline tests without ONNX weights. */
	readonly runner?: LocalEmbedRunner;
}

export interface LocalEmbedTextsOptions {
	readonly role?: LocalEmbeddingRole;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

export interface LocalEmbeddingResult {
	readonly vectors: number[][];
	readonly dimension: number;
	readonly model: string;
	readonly cachedCount: number;
}

export interface LocalEmbeddingService {
	embedTexts(texts: readonly string[], options?: LocalEmbedTextsOptions): Promise<LocalEmbeddingResult>;
	getLocalEmbeddingStatus(): Promise<LocalEmbeddingStatusView>;
	getDiagnostics(): LocalEmbedDiagnostics;
	ensureLocalEmbeddingInstalled(): Promise<LocalEmbeddingStatusView>;
	importLocalModelDir(dirPath: string): Promise<LocalEmbeddingStatusView>;
	getEndpoint(): Promise<LocalEmbedEndpoint>;
	getWorkerPid(): number | null;
	getCacheSize(): number;
	clearCache(): void;
	onProgress(cb: (status: LocalEmbeddingStatusView) => void): () => void;
	dispose(): Promise<void>;
}

function validateVector(vec: number[] | undefined, expectedDimension: number, label: string): number[] {
	if (!Array.isArray(vec) || vec.length !== expectedDimension) {
		throw new Error(
			`Local embedding dimension mismatch for ${label}: expected ${expectedDimension}, got ${Array.isArray(vec) ? vec.length : "invalid"}`,
		);
	}
	let sqNorm = 0;
	for (let d = 0; d < vec.length; d++) {
		const val = vec[d];
		if (typeof val !== "number" || !Number.isFinite(val)) {
			throw new Error(`Local embedding returned NaN or Infinity for ${label} at ${d}`);
		}
		sqNorm += val * val;
	}
	if (!(sqNorm > 0)) throw new Error(`Local embedding returned zero-norm vector for ${label}`);
	return vec;
}

function attachDiagnostics(
	status: LocalEmbeddingStatusView,
	diag: LocalEmbedDiagnostics,
): LocalEmbeddingStatusView {
	return {
		...status,
		embedCallCount: diag.embedCallCount,
		embedTimeoutCount: diag.embedTimeoutCount,
		embedTimeoutRate: diag.embedTimeoutRate,
		cacheHitCount: diag.cacheHitCount,
		inFlightDedupCount: diag.inFlightDedupCount,
	};
}

function createRunnerStatus(
	manifest: LocalEmbedModelManifest,
	disposed: boolean,
	diag: LocalEmbedDiagnostics,
): LocalEmbeddingStatusView {
	return attachDiagnostics(
		{
			installed: !disposed,
			runtimeReady: !disposed,
			platformSupported: true,
			modelId: manifest.modelId,
			dimension: manifest.dimension,
			dtype: manifest.dtype,
			modelDir: null,
			runtimeDir: null,
			diskBytes: 0,
			state: disposed ? "not-installed" : "ready-idle",
			...(disposed ? { embeddingUnavailableReason: "disposed" } : {}),
		},
		diag,
	);
}

async function embedWithCoordinator(
	texts: readonly string[],
	embedOpts: LocalEmbedTextsOptions,
	manifest: LocalEmbedModelManifest,
	coordinator: LocalEmbedCoordinator,
	defaultTimeoutMs: number | undefined,
	runSingle: (prefixed: string, signal: AbortSignal) => Promise<number[]>,
): Promise<LocalEmbeddingResult> {
	if (!Array.isArray(texts) || texts.length === 0) {
		return { vectors: [], dimension: manifest.dimension, model: manifest.modelId, cachedCount: 0 };
	}
	coordinator.recordCall();
	const role: LocalEmbeddingRole = embedOpts.role ?? "passage";
	const timeoutMs = embedOpts.timeoutMs ?? defaultTimeoutMs;
	const batchController = new AbortController();
	const onCallerAbort = () => batchController.abort(embedOpts.signal?.reason);
	if (embedOpts.signal) {
		if (embedOpts.signal.aborted) batchController.abort(embedOpts.signal.reason);
		else embedOpts.signal.addEventListener("abort", onCallerAbort, { once: true });
	}
	let timer: ReturnType<typeof setTimeout> | null = null;
	if (typeof timeoutMs === "number" && timeoutMs > 0) {
		timer = setTimeout(() => {
			batchController.abort(new Error(`Local embedding request timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();
	}
	let cachedCount = 0;
	try {
		const resolved = await Promise.all(
			texts.map(async (rawText) => {
				const normalized = normalizeCacheText(rawText);
				const prefixed = applyEmbeddingRolePrefix(normalized, role, manifest);
				const cacheKey = `${manifest.modelId}\0${role}\0${prefixed}`;
				const entry = await coordinator.resolveKey(cacheKey, (sig) => runSingle(prefixed, sig), {
					signal: batchController.signal,
					countTimeout: false,
				});
				if (entry.fromCache) cachedCount += 1;
				return entry.vector;
			}),
		);
		return { vectors: resolved, dimension: manifest.dimension, model: manifest.modelId, cachedCount };
	} catch (error) {
		if (!batchController.signal.aborted) batchController.abort(error);
		if (isTimeoutError(error)) coordinator.recordTimeout();
		throw error;
	} finally {
		if (timer) clearTimeout(timer);
		embedOpts.signal?.removeEventListener("abort", onCallerAbort);
	}
}

/**
 * Creates the built-in local 384-dim multilingual embedding service (`__local__`).
 * Supports lazy worker startup, idle shutdown to 0 MB / 0% CPU, LRU query caching,
 * concurrent in-flight deduplication, timeout cancellation, and offline custom runner injection.
 */
export function createLocalEmbeddingService(options: LocalEmbeddingServiceOptions): LocalEmbeddingService {
	const manifest = options.manifest ?? resolveLocalEmbedManifest(options.modelId);
	const coordinator = new LocalEmbedCoordinator(options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
	const rootDir = options.rootDir ?? join(options.agentDir(), "drone", "local-embed");
	const sharedRuntimeDir =
		options.sharedRuntimeDir ?? join(options.agentDir(), "drone", "local-laya", "runtime");
	const state = { disposed: false };
	const bridge = options.runner
		? null
		: new LocalEmbedBridge({
				modelDir: "",
				runtimeDir: "",
				manifest,
				idleTimeoutMs: options.idleTimeoutMs,
				...options.bridgeOverrides,
			});
	const installer = createLocalEmbedInstaller({
		...options.installerOptions,
		agentDir: options.agentDir,
		rootDir,
		sharedRuntimeDir,
		manifest,
		isWorkerRunning: () => bridge?.getRuntimeState() === "running",
	});
	return buildEmbeddingServicePort({ options, manifest, coordinator, bridge, installer, state });
}

function buildEmbeddingServicePort(ctx: {
	options: LocalEmbeddingServiceOptions;
	manifest: LocalEmbedModelManifest;
	coordinator: LocalEmbedCoordinator;
	bridge: LocalEmbedBridge | null;
	installer: ReturnType<typeof createLocalEmbedInstaller>;
	state: { disposed: boolean };
}): LocalEmbeddingService {
	const { options, manifest, coordinator, bridge, installer, state } = ctx;
	const syncBridge = async (status: LocalEmbeddingStatusView): Promise<boolean> => {
		if (!bridge || !status.installed || !status.modelDir || !status.runtimeDir) return false;
		await bridge.reconfigure({ modelDir: status.modelDir, runtimeDir: status.runtimeDir, manifest });
		return true;
	};
	const runSingle = async (prefixed: string, signal: AbortSignal): Promise<number[]> => {
		if (options.runner) {
			const res = await options.runner.embed([prefixed], { signal });
			return validateVector(res.vectors?.[0], manifest.dimension, manifest.modelId);
		}
		let status = await installer.getStatus();
		if (!status.installed && options.autoInstall) status = await installer.ensureInstalled();
		if (!(await syncBridge(status)) || !bridge) {
			throw new Error(
				`Local embedding model (${manifest.modelId}) is not installed. Call ensureLocalEmbeddingInstalled() first.`,
			);
		}
		const res = await bridge.embed([prefixed], { signal });
		return validateVector(res.vectors?.[0], manifest.dimension, manifest.modelId);
	};
	return {
		embedTexts: async (texts, embedOpts = {}) => {
			if (state.disposed) throw new Error("LocalEmbeddingService has been disposed");
			return embedWithCoordinator(
				texts,
				embedOpts,
				manifest,
				coordinator,
				options.defaultTimeoutMs,
				runSingle,
			);
		},
		getLocalEmbeddingStatus: async () => {
			const diag = coordinator.getDiagnostics();
			if (options.runner) return createRunnerStatus(manifest, state.disposed, diag);
			return attachDiagnostics(await installer.getStatus(), diag);
		},
		getDiagnostics: () => coordinator.getDiagnostics(),
		ensureLocalEmbeddingInstalled: async () => {
			const diag = coordinator.getDiagnostics();
			if (options.runner) return createRunnerStatus(manifest, state.disposed, diag);
			const status = await installer.ensureInstalled();
			await syncBridge(status);
			return attachDiagnostics(status, diag);
		},
		importLocalModelDir: async (dirPath: string) => {
			const status = await installer.importLocalModelDir(dirPath);
			await syncBridge(status);
			return attachDiagnostics(status, coordinator.getDiagnostics());
		},
		getEndpoint: async () => {
			if (!bridge) throw new Error("Loopback endpoint is unavailable when using an injected custom runner");
			const status = await installer.getStatus();
			if (!(await syncBridge(status))) {
				throw new Error(`Local embedding model (${manifest.modelId}) is not installed`);
			}
			return bridge.getEndpoint();
		},
		getWorkerPid: () => bridge?.getWorkerPid() ?? null,
		getCacheSize: () => coordinator.getCacheSize(),
		clearCache: () => coordinator.clearCache(),
		onProgress: (cb) => installer.onProgress(cb),
		dispose: async () => {
			state.disposed = true;
			coordinator.cancelAll(new Error("LocalEmbeddingService has been disposed"));
			coordinator.clearCache();
			await installer.cancel();
			if (bridge) await bridge.dispose();
			if (options.runner?.dispose) await options.runner.dispose();
		},
	};
}
