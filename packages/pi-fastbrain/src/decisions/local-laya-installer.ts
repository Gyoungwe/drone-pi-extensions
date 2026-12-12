import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
	LocalLayaInstallProgress,
	LocalLayaInstallStage,
	LocalLayaModelSource,
	LocalLayaStatusView,
} from "../contracts.js";

import { downloadWithFallback, type LayaDownloadTask } from "./local-laya-download.js";
import {
	buildLayaDownloadUrls,
	LOCAL_LAYA_MANIFEST,
	type LocalLayaManifest,
	resolveSupportedLayaPlatform,
	type SupportedLayaPlatform,
} from "./local-laya-manifest.js";
import {
	atomicReplaceDir,
	computeFileSha256,
	dirDiskBytes,
	extractTarGz,
	fileSizeIfExists,
	validateLocalLayaModelDir,
} from "./local-laya-tar.js";
import { createDecisionStore, type DecisionStore } from "./store.js";

export { validateLocalLayaModelDir };

const ONE_GIB = 1024 * 1024 * 1024;
const PROGRESS_THROTTLE_MS = 100;
const INSTALL_BUSY_ERR =
	"Local Laya installation is in progress; cancel or wait before importing a custom directory.";

export interface LocalLayaInstallerPort {
	getStatus(): Promise<LocalLayaStatusView>;
	install(): Promise<LocalLayaStatusView>;
	cancel(): Promise<void>;
	uninstall(): Promise<LocalLayaStatusView>;
	importLocalModelDir(dirPath: string): Promise<LocalLayaStatusView>;
	onProgress(cb: (status: LocalLayaStatusView) => void): () => void;
}

export interface LocalLayaInstallerOptions {
	readonly agentDir: () => string;
	readonly rootDir?: string;
	readonly store?: DecisionStore;
	readonly fetch?: typeof fetch;
	readonly statfs?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly manifest?: LocalLayaManifest;
	readonly minFreeBytes?: number;
	readonly validateUrl?: (url: string | URL) => URL;
	readonly isWorkerRunning?: () => boolean;
}

interface InstallerCtx {
	readonly opts: LocalLayaInstallerOptions;
	readonly store: DecisionStore;
	readonly manifest: LocalLayaManifest;
	readonly platformKey: SupportedLayaPlatform | null;
	readonly rootDir: () => string;
	readonly state: {
		controller: AbortController | null;
		activePromise: Promise<LocalLayaStatusView> | null;
		progress?: LocalLayaInstallProgress;
		lastError?: string;
		lastEmitAt: number;
	};
	readonly emit: (snapshot: LocalLayaStatusView, force?: boolean) => void;
}

async function compatibleRuntime(dir: string, ctx: InstallerCtx): Promise<boolean> {
	if (!ctx.platformKey) return false;
	try {
		const ready = JSON.parse(await readFile(join(dir, ".ready.json"), "utf8"));
		return (
			ready?.platformKey === ctx.platformKey &&
			ready.ortVersion === ctx.manifest.runtimes[ctx.platformKey].ortVersion
		);
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
async function readInstallerStatus(ctx: InstallerCtx): Promise<LocalLayaStatusView> {
	const rtDir = join(ctx.rootDir(), "runtime");
	const rtReady = await compatibleRuntime(rtDir, ctx);
	const rtBytes = rtReady ? await dirDiskBytes(rtDir) : 0;
	const base: LocalLayaStatusView = {
		installed: false,
		runtimeReady: rtReady,
		platformSupported: ctx.platformKey !== null,
		modelId: null,
		modelSource: null,
		modelDir: null,
		diskBytes: rtBytes,
		state: ctx.state.lastError ? "error" : "not-installed",
		...(ctx.state.lastError ? { error: ctx.state.lastError } : {}),
	};
	if (ctx.state.controller) {
		return {
			...base,
			modelId: ctx.manifest.modelId,
			modelSource: "builtin-hf",
			state: "installing",
			...(ctx.state.progress ? { progress: ctx.state.progress } : {}),
		};
	}
	const customDir = (await ctx.store.readSettings()).localModelDir ?? null;
	const candidates: Array<{ source: LocalLayaModelSource; id: string; dir: string }> = [
		...(customDir ? [{ source: "custom-local" as const, id: basename(customDir), dir: customDir }] : []),
		{
			source: "builtin-hf",
			id: ctx.manifest.modelId,
			dir: join(ctx.rootDir(), "models", ctx.manifest.modelId),
		},
	];
	for (const c of candidates) {
		const check = await validateLocalLayaModelDir(c.dir);
		if (check.ok) {
			return {
				...base,
				installed: rtReady,
				modelId: c.id,
				modelSource: c.source,
				modelDir: c.dir,
				diskBytes: rtBytes + check.diskBytes,
				state: rtReady ? (ctx.opts.isWorkerRunning?.() ? "running" : "ready-idle") : "not-installed",
			};
		}
	}
	return base;
}

async function verifyAndExtract(
	ctx: InstallerCtx,
	tasks: readonly LayaDownloadTask[],
	rtArchive: string,
	stagingDir: string,
	doneBytes: number,
	push: (stage: LocalLayaInstallStage, bytes: number, file?: string, force?: boolean) => Promise<void>,
): Promise<void> {
	for (const task of tasks) {
		await push("verifying", doneBytes, task.label, true);
		const { sha256, bytes } = await computeFileSha256(task.destPath);
		if (task.expectedBytes > 0 && bytes !== task.expectedBytes) {
			throw new Error(`Size mismatch for ${task.label}: expected ${task.expectedBytes}, got ${bytes}`);
		}
		if (task.expectedSha256 && sha256 !== task.expectedSha256.toLowerCase()) {
			throw new Error(`SHA-256 mismatch for ${task.label}`);
		}
	}
	if (!ctx.platformKey) return;
	const rt = ctx.manifest.runtimes[ctx.platformKey];
	await push("extracting", doneBytes, rt.githubAssetName, true);
	const stagedRt = join(stagingDir, "runtime");
	await extractTarGz(rtArchive, stagedRt);
	const meta = JSON.stringify({
		platformKey: ctx.platformKey,
		ortVersion: rt.ortVersion,
		installedAt: Date.now(),
	});
	await writeFile(join(stagedRt, ".ready.json"), meta, { mode: 0o600 });
	await atomicReplaceDir(stagedRt, join(ctx.rootDir(), "runtime"));
	const modelSub = join("models", ctx.manifest.modelId);
	await atomicReplaceDir(join(stagingDir, modelSub), join(ctx.rootDir(), modelSub));
}

async function runInstallFlow(ctx: InstallerCtx, controller: AbortController): Promise<void> {
	const target = `${ctx.opts.platform ?? process.platform}-${ctx.opts.arch ?? process.arch}`;
	if (!ctx.platformKey) throw new Error(`Local Laya is not supported on ${target}`);
	const rt = ctx.manifest.runtimes[ctx.platformKey];
	const totalBytes = rt.bytes + ctx.manifest.files.reduce((sum, f) => sum + f.bytes, 0);
	const push = async (stage: LocalLayaInstallStage, bytes: number, file?: string, force = false) => {
		ctx.state.progress = { stage, downloadedBytes: bytes, totalBytes, ...(file ? { file } : {}) };
		if (!force && Date.now() - ctx.state.lastEmitAt < PROGRESS_THROTTLE_MS) return;
		ctx.emit(await readInstallerStatus(ctx), force);
	};
	const stagingDir = join(ctx.rootDir(), `.staging-${randomUUID()}`);
	try {
		await push("checking", 0, undefined, true);
		await mkdir(ctx.rootDir(), { recursive: true, mode: 0o700 });
		const fsStats = await (ctx.opts.statfs ?? statfs)(ctx.rootDir());
		const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
		if (freeBytes < (ctx.opts.minFreeBytes ?? ONE_GIB)) {
			throw new Error(`Insufficient disk space: ${(freeBytes / ONE_GIB).toFixed(2)} GiB free`);
		}
		await mkdir(stagingDir, { recursive: true, mode: 0o700 });
		const rtArchive = join(stagingDir, "runtime.tgz");
		const stagedModelDir = join(stagingDir, "models", ctx.manifest.modelId);
		const tasks: LayaDownloadTask[] = [
			{
				stage: "downloading-runtime",
				label: rt.githubAssetName,
				urls: buildLayaDownloadUrls(rt.hfPath, rt.githubAssetName, ctx.manifest),
				destPath: rtArchive,
				expectedBytes: rt.bytes,
				expectedSha256: rt.sha256,
			},
			...ctx.manifest.files.map((f) => ({
				stage: "downloading-model" as const,
				label: f.relPath,
				urls: buildLayaDownloadUrls(f.hfPath, f.githubAssetName, ctx.manifest),
				destPath: join(stagedModelDir, f.relPath),
				expectedBytes: f.bytes,
				expectedSha256: f.sha256,
			})),
		];
		let doneBytes = 0;
		for (const task of tasks) {
			await push(task.stage, doneBytes, task.label, true);
			await downloadWithFallback(ctx.opts, task, controller.signal, (b) => {
				void push(task.stage, doneBytes + b, task.label);
			});
			doneBytes += await fileSizeIfExists(task.destPath);
		}
		await verifyAndExtract(ctx, tasks, rtArchive, stagingDir, doneBytes, push);
		await ctx.store.updateSettings((cur) => ({ ...cur, localModelDir: null }));
		await push("ready", totalBytes, undefined, true);
		ctx.state.lastError = undefined;
	} catch (error) {
		ctx.state.lastError = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		await rm(stagingDir, { recursive: true, force: true });
	}
}

/** Creates the Local Laya dual-mirror installer, verifier, and local model directory manager. */
export function createLocalLayaInstaller(options: LocalLayaInstallerOptions): LocalLayaInstallerPort {
	const listeners = new Set<(status: LocalLayaStatusView) => void>();
	const state: InstallerCtx["state"] = { controller: null, activePromise: null, lastEmitAt: 0 };
	const ctx: InstallerCtx = {
		opts: options,
		store: options.store ?? createDecisionStore(options.agentDir),
		manifest: options.manifest ?? LOCAL_LAYA_MANIFEST,
		platformKey: resolveSupportedLayaPlatform(options.platform, options.arch),
		rootDir: () => options.rootDir ?? join(options.agentDir(), "drone", "local-laya"),
		state,
		emit: (snapshot, force = false) => {
			const now = Date.now();
			if (!force && now - state.lastEmitAt < PROGRESS_THROTTLE_MS) return;
			state.lastEmitAt = now;
			for (const cb of listeners) cb(snapshot);
		},
	};
	const abortActive = async () => {
		state.controller?.abort();
		if (state.activePromise) await state.activePromise.catch(() => undefined);
	};
	const emitFresh = async () => {
		state.lastError = undefined;
		const next = await readInstallerStatus(ctx);
		ctx.emit(next, true);
		return next;
	};
	return {
		getStatus: () => readInstallerStatus(ctx),
		install: async () => {
			if (state.controller) throw new Error("Local Laya installation already in progress");
			const controller = new AbortController();
			Object.assign(state, { controller, lastError: undefined, progress: undefined });
			const promise = runInstallFlow(ctx, controller)
				.finally(() => Object.assign(state, { controller: null, activePromise: null, progress: undefined }))
				.then(emitFresh, async (err) => {
					ctx.emit(await readInstallerStatus(ctx), true);
					throw err;
				});
			state.activePromise = promise;
			return promise;
		},
		cancel: abortActive,
		uninstall: async () => {
			await abortActive();
			await Promise.all([
				rm(join(ctx.rootDir(), "models"), { recursive: true, force: true }),
				rm(join(ctx.rootDir(), "runtime"), { recursive: true, force: true }),
			]);
			await ctx.store.updateSettings((cur) => ({ ...cur, localModelDir: null }));
			return emitFresh();
		},
		importLocalModelDir: async (dirPath: string) => {
			if (state.controller || state.activePromise) throw new Error(INSTALL_BUSY_ERR);
			const resolved = resolve(dirPath.trim());
			const check = await validateLocalLayaModelDir(resolved);
			if (!check.ok)
				throw new Error(`Invalid Local Laya model directory (missing: ${check.missing.join(", ")})`);
			await ctx.store.updateSettings((cur) => ({ ...cur, localModelDir: resolved }));
			return emitFresh();
		},
		onProgress: (cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
	};
}
