import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { LocalLayaInstallProgress, LocalLayaInstallStage } from "../contracts.js";
import {
	downloadWithFallback,
	type LayaDownloadDeps,
	type LayaDownloadTask,
} from "../decisions/local-laya-download.js";
import {
	buildLayaDownloadUrls,
	LOCAL_LAYA_MANIFEST,
	type LocalLayaManifest,
	resolveSupportedLayaPlatform,
	type SupportedLayaPlatform,
} from "../decisions/local-laya-manifest.js";
import {
	atomicReplaceDir,
	dirDiskBytes,
	extractTarGz,
	fileSizeIfExists,
} from "../decisions/local-laya-tar.js";
import {
	assertQuantizedOnnxFile,
	assertSafeEmbedModelId,
	buildEmbedDownloadUrls,
	type LocalEmbeddingStatusView,
	type LocalEmbedModelManifest,
	type LocalEmbedRuntimeState,
	MULTILINGUAL_E5_SMALL_MANIFEST,
	resolveSafeEmbedPath,
	validateLocalEmbedModelDir,
	verifyEmbedDownloadTasks,
} from "./local-embed-manifest.js";

export type { LocalEmbeddingStatusView, LocalEmbedRuntimeState };

const MIN_FREE_BYTES = 512 * 1024 * 1024;
const PROGRESS_THROTTLE_MS = 100;

export interface LocalEmbedInstallerOptions extends LayaDownloadDeps {
	readonly agentDir: () => string;
	readonly rootDir?: string;
	readonly sharedRuntimeDir?: string;
	readonly manifest?: LocalEmbedModelManifest;
	readonly layaManifest?: LocalLayaManifest;
	readonly statfs?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly minFreeBytes?: number;
	readonly isWorkerRunning?: () => boolean;
}

export interface LocalEmbedInstallerPort {
	getStatus(): Promise<LocalEmbeddingStatusView>;
	ensureInstalled(): Promise<LocalEmbeddingStatusView>;
	cancel(): Promise<void>;
	uninstall(): Promise<LocalEmbeddingStatusView>;
	importLocalModelDir(dirPath: string): Promise<LocalEmbeddingStatusView>;
	onProgress(cb: (status: LocalEmbeddingStatusView) => void): () => void;
}

interface EmbedInstallerCtx {
	readonly opts: LocalEmbedInstallerOptions;
	readonly manifest: LocalEmbedModelManifest;
	readonly layaManifest: LocalLayaManifest;
	readonly platformKey: SupportedLayaPlatform | null;
	readonly rootDir: () => string;
	readonly sharedRuntimeDir: () => string;
	readonly state: {
		controller: AbortController | null;
		activePromise: Promise<LocalEmbeddingStatusView> | null;
		customModelDir: string | null;
		progress?: LocalLayaInstallProgress;
		lastError?: string;
		lastEmitAt: number;
	};
	readonly emit: (snapshot: LocalEmbeddingStatusView, force?: boolean) => void;
}

async function isCompatibleRuntime(dir: string, ctx: EmbedInstallerCtx): Promise<boolean> {
	if (!ctx.platformKey) return false;
	try {
		const ready = JSON.parse(await readFile(join(dir, ".ready.json"), "utf8"));
		return (
			ready?.platformKey === ctx.platformKey &&
			ready.ortVersion === ctx.layaManifest.runtimes[ctx.platformKey].ortVersion
		);
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function resolveReadyRuntimeDir(ctx: EmbedInstallerCtx): Promise<string | null> {
	const ownRuntime = join(ctx.rootDir(), "runtime");
	if (await isCompatibleRuntime(ownRuntime, ctx)) return ownRuntime;
	const sharedRuntime = ctx.sharedRuntimeDir();
	return sharedRuntime !== ownRuntime && (await isCompatibleRuntime(sharedRuntime, ctx))
		? sharedRuntime
		: null;
}

async function readEmbedInstallerStatus(ctx: EmbedInstallerCtx): Promise<LocalEmbeddingStatusView> {
	const runtimeDir = await resolveReadyRuntimeDir(ctx);
	const runtimeReady = runtimeDir !== null;
	const runtimeBytes = runtimeReady ? await dirDiskBytes(runtimeDir) : 0;
	const unavailableReason = !ctx.platformKey
		? "unsupported-platform"
		: ctx.state.lastError
			? "download-failed"
			: "not-installed";
	const common = {
		runtimeReady,
		platformSupported: ctx.platformKey !== null,
		modelId: ctx.manifest.modelId,
		dimension: ctx.manifest.dimension,
		dtype: ctx.manifest.dtype,
		runtimeDir,
	};
	if (ctx.state.controller) {
		return {
			...common,
			installed: false,
			modelDir: null,
			diskBytes: runtimeBytes,
			state: "installing",
			embeddingUnavailableReason: "installing",
			...(ctx.state.progress ? { progress: ctx.state.progress } : {}),
		};
	}
	const candidates = [
		...(ctx.state.customModelDir ? [ctx.state.customModelDir] : []),
		join(ctx.rootDir(), "models", ctx.manifest.modelId),
	];
	for (const dir of candidates) {
		const check = await validateLocalEmbedModelDir(dir, ctx.manifest);
		if (!check.ok) continue;
		return {
			...common,
			installed: runtimeReady,
			modelDir: dir,
			diskBytes: runtimeBytes + check.diskBytes,
			state: runtimeReady ? (ctx.opts.isWorkerRunning?.() ? "running" : "ready-idle") : "not-installed",
			...(!runtimeReady ? { embeddingUnavailableReason: "runtime-not-installed" } : {}),
		};
	}
	return {
		...common,
		installed: false,
		modelDir: null,
		diskBytes: runtimeBytes,
		state: ctx.state.lastError ? "error" : "not-installed",
		embeddingUnavailableReason: unavailableReason,
		...(ctx.state.lastError ? { error: ctx.state.lastError, downloadError: ctx.state.lastError } : {}),
	};
}

function buildInstallTasks(
	ctx: EmbedInstallerCtx,
	stagingDir: string,
	rtArchive: string,
	includeRuntime: boolean,
): LayaDownloadTask[] {
	const modelId = assertSafeEmbedModelId(ctx.manifest.modelId);
	const stagedModelDir = join(stagingDir, "models", modelId);
	const rt = includeRuntime && ctx.platformKey ? ctx.layaManifest.runtimes[ctx.platformKey] : null;
	const modelTasks: LayaDownloadTask[] = ctx.manifest.files.map((f) => ({
		stage: "downloading-model",
		label: f.relPath,
		urls: buildEmbedDownloadUrls(f.hfPath, ctx.manifest),
		destPath: resolveSafeEmbedPath(stagedModelDir, f.relPath),
		expectedBytes: f.bytes,
		expectedSha256: f.sha256,
	}));
	if (!rt) return modelTasks;
	return [
		{
			stage: "downloading-runtime",
			label: rt.githubAssetName,
			urls: buildLayaDownloadUrls(rt.hfPath, rt.githubAssetName, ctx.layaManifest),
			destPath: rtArchive,
			expectedBytes: rt.bytes,
			expectedSha256: rt.sha256,
		},
		...modelTasks,
	];
}

async function finalizeStagedEmbedInstall(
	ctx: EmbedInstallerCtx,
	stagingDir: string,
	rtArchive: string,
	existingRuntime: string | null,
	doneBytes: number,
	push: (stage: LocalLayaInstallStage, bytes: number, file?: string, force?: boolean) => Promise<void>,
): Promise<void> {
	if (!existingRuntime && ctx.platformKey) {
		const rt = ctx.layaManifest.runtimes[ctx.platformKey];
		await push("extracting", doneBytes, rt.githubAssetName, true);
		const stagedRt = join(stagingDir, "runtime");
		await extractTarGz(rtArchive, stagedRt);
		await writeFile(
			join(stagedRt, ".ready.json"),
			JSON.stringify({ platformKey: ctx.platformKey, ortVersion: rt.ortVersion, installedAt: Date.now() }),
			{ mode: 0o600 },
		);
		await atomicReplaceDir(stagedRt, join(ctx.rootDir(), "runtime"));
	}
	const modelSub = join("models", assertSafeEmbedModelId(ctx.manifest.modelId));
	await atomicReplaceDir(join(stagingDir, modelSub), join(ctx.rootDir(), modelSub));
	ctx.state.customModelDir = null;
}

async function runEmbedInstallFlow(ctx: EmbedInstallerCtx, controller: AbortController): Promise<void> {
	assertQuantizedOnnxFile(ctx.manifest.onnxFile);
	if (!ctx.platformKey)
		throw new Error(
			`Local embedding runtime is not supported on ${ctx.opts.platform ?? process.platform}-${ctx.opts.arch ?? process.arch}`,
		);
	const existingRuntime = await resolveReadyRuntimeDir(ctx);
	const rt = ctx.layaManifest.runtimes[ctx.platformKey];
	const totalBytes = (existingRuntime ? 0 : rt.bytes) + ctx.manifest.files.reduce((s, f) => s + f.bytes, 0);
	const push = async (stage: LocalLayaInstallStage, bytes: number, file?: string, force = false) => {
		ctx.state.progress = { stage, downloadedBytes: bytes, totalBytes, ...(file ? { file } : {}) };
		if (!force && Date.now() - ctx.state.lastEmitAt < PROGRESS_THROTTLE_MS) return;
		ctx.emit(await readEmbedInstallerStatus(ctx), force);
	};
	const stagingDir = join(ctx.rootDir(), `.staging-${randomUUID()}`);
	try {
		await push("checking", 0, undefined, true);
		await mkdir(ctx.rootDir(), { recursive: true, mode: 0o700 });
		const fsStats = await (ctx.opts.statfs ?? statfs)(ctx.rootDir());
		const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
		if (freeBytes < (ctx.opts.minFreeBytes ?? MIN_FREE_BYTES))
			throw new Error(`Insufficient disk space: ${(freeBytes / (1024 * 1024)).toFixed(0)} MiB free`);
		await mkdir(stagingDir, { recursive: true, mode: 0o700 });
		const rtArchive = join(stagingDir, "runtime.tgz");
		const tasks = buildInstallTasks(ctx, stagingDir, rtArchive, !existingRuntime);
		let doneBytes = 0;
		for (const task of tasks) {
			await push(task.stage, doneBytes, task.label, true);
			await downloadWithFallback(
				ctx.opts,
				task,
				controller.signal,
				(b) => void push(task.stage, doneBytes + b, task.label),
			);
			doneBytes += await fileSizeIfExists(task.destPath);
		}
		await verifyEmbedDownloadTasks(tasks, doneBytes, push);
		await finalizeStagedEmbedInstall(ctx, stagingDir, rtArchive, existingRuntime, doneBytes, push);
		await push("ready", totalBytes, undefined, true);
		ctx.state.lastError = undefined;
	} catch (error) {
		ctx.state.lastError = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		await rm(stagingDir, { recursive: true, force: true });
	}
}

function buildInstallerPort(
	ctx: EmbedInstallerCtx,
	listeners: Set<(status: LocalEmbeddingStatusView) => void>,
): LocalEmbedInstallerPort {
	const { state } = ctx;
	const abortActive = async () => {
		state.controller?.abort();
		if (state.activePromise) await state.activePromise.catch(() => undefined);
	};
	const emitFresh = async () => {
		state.lastError = undefined;
		const next = await readEmbedInstallerStatus(ctx);
		ctx.emit(next, true);
		return next;
	};
	return {
		getStatus: () => readEmbedInstallerStatus(ctx),
		ensureInstalled: async () => {
			const current = await readEmbedInstallerStatus(ctx);
			if (current.installed) return current;
			if (state.activePromise) return state.activePromise;
			const controller = new AbortController();
			Object.assign(state, { controller, lastError: undefined, progress: undefined });
			const promise = runEmbedInstallFlow(ctx, controller)
				.finally(() => Object.assign(state, { controller: null, activePromise: null, progress: undefined }))
				.then(emitFresh, async (err) => {
					ctx.emit(await readEmbedInstallerStatus(ctx), true);
					throw err;
				});
			state.activePromise = promise;
			return promise;
		},
		cancel: abortActive,
		uninstall: async () => {
			await abortActive();
			await Promise.all([
				rm(join(ctx.rootDir(), "models", ctx.manifest.modelId), { recursive: true, force: true }),
				rm(join(ctx.rootDir(), "runtime"), { recursive: true, force: true }),
			]);
			state.customModelDir = null;
			return emitFresh();
		},
		importLocalModelDir: async (dirPath: string) => {
			if (state.controller || state.activePromise)
				throw new Error("Local embedding installation is in progress; cancel or wait before importing.");
			const resolved = resolve(dirPath.trim());
			const check = await validateLocalEmbedModelDir(resolved, ctx.manifest);
			if (!check.ok)
				throw new Error(`Invalid local embedding model directory (missing: ${check.missing.join(", ")})`);
			state.customModelDir = resolved;
			return emitFresh();
		},
		onProgress: (cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
	};
}

/** Creates the Local Embedding installer sharing Laya's single-platform ORT runtime and dual-mirror downloader. */
export function createLocalEmbedInstaller(options: LocalEmbedInstallerOptions): LocalEmbedInstallerPort {
	const listeners = new Set<(status: LocalEmbeddingStatusView) => void>();
	const state: EmbedInstallerCtx["state"] = {
		controller: null,
		activePromise: null,
		customModelDir: null,
		lastEmitAt: 0,
	};
	const manifest = options.manifest ?? MULTILINGUAL_E5_SMALL_MANIFEST;
	assertSafeEmbedModelId(manifest.modelId);
	const ctx: EmbedInstallerCtx = {
		opts: options,
		manifest,
		layaManifest: options.layaManifest ?? LOCAL_LAYA_MANIFEST,
		platformKey: resolveSupportedLayaPlatform(options.platform, options.arch),
		rootDir: () => options.rootDir ?? join(options.agentDir(), "drone", "local-embed"),
		sharedRuntimeDir: () =>
			options.sharedRuntimeDir ?? join(options.agentDir(), "drone", "local-laya", "runtime"),
		state,
		emit: (snapshot, force = false) => {
			const now = Date.now();
			if (!force && now - state.lastEmitAt < PROGRESS_THROTTLE_MS) return;
			state.lastEmitAt = now;
			for (const cb of listeners) cb(snapshot);
		},
	};
	return buildInstallerPort(ctx, listeners);
}
