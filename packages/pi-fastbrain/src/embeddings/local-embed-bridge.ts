import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { resolveLayaWorkerRuntime } from "../decisions/worker-paths.js";
import { resolveEmbedWorkerScriptPath, startLoopbackEmbedServer } from "./local-embed-http.js";
import {
	assertQuantizedOnnxFile,
	collectHostNetworkEnv,
	type LocalEmbedModelManifest,
	MULTILINGUAL_E5_SMALL_MANIFEST,
} from "./local-embed-manifest.js";

export { resolveEmbedWorkerScriptPath };

export type LocalEmbedBridgeState = "ready-idle" | "running";

export interface LocalEmbedEndpoint {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly modelId: string;
	readonly dimension: number;
}

export interface LocalEmbedBridgeConfig {
	readonly modelDir: string;
	readonly runtimeDir: string;
	readonly manifest?: LocalEmbedModelManifest;
	readonly onnxFile?: string;
	readonly idleTimeoutMs?: number;
	readonly requestTimeoutMs?: number;
	readonly startupTimeoutMs?: number;
	readonly threads?: number;
	readonly workerScriptPath?: string;
	readonly slotDir?: string;
	readonly resourcesPath?: string;
	readonly nodeBinary?: string;
	readonly isPackaged?: boolean;
	readonly tokenizersEntry?: string;
	readonly maxBodyBytes?: number;
	readonly onStateChange?: (state: LocalEmbedBridgeState) => void;
}

type WorkerMsg = { id?: string; type?: string; ok?: boolean; result?: unknown; error?: string };
type Pending = {
	readonly child: ChildProcess;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const abortReason = (signal: AbortSignal): Error =>
	signal.reason instanceof Error ? signal.reason : new Error("Local embed worker request aborted");

function workerKey(c: LocalEmbedBridgeConfig): string {
	return [
		c.modelDir,
		c.runtimeDir,
		c.manifest?.modelId,
		c.onnxFile,
		c.threads,
		c.workerScriptPath,
		c.nodeBinary,
		c.tokenizersEntry,
	].join("\0");
}

/**
 * Isolated child-process bridge for local ONNX embeddings.
 * Provides direct IPC embedding and a loopback-only OpenAI-compatible `/v1/embeddings` endpoint,
 * with lazy spawn, AbortSignal task cancellation, and deterministic idle shutdown (0 MB / 0% CPU).
 */
export class LocalEmbedBridge {
	private config: LocalEmbedBridgeConfig;
	private readonly token = randomBytes(32).toString("hex");
	private server: Server | null = null;
	private serverStart: Promise<number> | null = null;
	private worker: ChildProcess | null = null;
	private workerStart: Promise<ChildProcess> | null = null;
	private readonly pending = new Map<string, Pending>();
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private inFlight = 0;
	private seq = 0;
	private disposed = false;

	constructor(config: LocalEmbedBridgeConfig) {
		this.config = { ...config };
	}

	private manifest(): LocalEmbedModelManifest {
		return this.config.manifest ?? MULTILINGUAL_E5_SMALL_MANIFEST;
	}

	getRuntimeState = (): LocalEmbedBridgeState => (this.worker || this.workerStart ? "running" : "ready-idle");
	getWorkerPid = (): number | null => this.worker?.pid ?? null;

	async getEndpoint(): Promise<LocalEmbedEndpoint> {
		if (this.disposed) throw new Error("LocalEmbedBridge has been disposed");
		if (!this.serverStart) {
			this.serverStart = startLoopbackEmbedServer({
				token: this.token,
				getManifest: () => this.manifest(),
				getMaxBodyBytes: () => this.config.maxBodyBytes ?? 2 * 1024 * 1024,
				embed: (texts) => this.embed(texts),
			}).then(
				({ server, port }) => {
					if (this.disposed) {
						server.close();
						throw new Error("LocalEmbedBridge has been disposed");
					}
					this.server = server;
					return port;
				},
				(err) => {
					this.serverStart = null;
					throw err;
				},
			);
		}
		const port = await this.serverStart;
		const manifest = this.manifest();
		return {
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: this.token,
			modelId: manifest.modelId,
			dimension: manifest.dimension,
		};
	}

	async embed(
		texts: readonly string[],
		opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
	): Promise<{ vectors: number[][]; dimension: number }> {
		const raw = await this.runWorkerTask("embed", { texts }, opts);
		if (!isRecord(raw) || !Array.isArray(raw.vectors) || typeof raw.dimension !== "number") {
			throw new Error("Local embed worker returned an invalid response");
		}
		return { vectors: raw.vectors as number[][], dimension: raw.dimension };
	}

	async ping(): Promise<{ pid: number; ready: boolean }> {
		const raw = await this.runWorkerTask("ping", undefined);
		if (!isRecord(raw) || typeof raw.pid !== "number") throw new Error("Local embed worker ping failed");
		return { pid: raw.pid, ready: Boolean(raw.ready) };
	}

	async reconfigure(patch: Partial<LocalEmbedBridgeConfig>): Promise<void> {
		const prevKey = workerKey(this.config);
		this.config = { ...this.config, ...patch };
		if (prevKey !== workerKey(this.config)) await this.stopWorker();
		else if (this.worker && this.inFlight === 0) this.resetIdleTimer(true);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.stopWorker();
		const srv = this.server;
		this.server = this.serverStart = null;
		if (srv) await new Promise<void>((done) => srv.close(() => done()));
	}

	private async runWorkerTask(
		type: "embed" | "ping",
		payload: unknown,
		opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
	): Promise<unknown> {
		if (this.disposed) throw new Error("LocalEmbedBridge has been disposed");
		if (opts.signal?.aborted) throw abortReason(opts.signal);
		this.resetIdleTimer(false);
		this.inFlight += 1;
		try {
			const alive =
				this.worker && this.worker.exitCode === null && this.worker.signalCode === null && !this.worker.killed
					? this.worker
					: null;
			if (!alive && !this.workerStart) {
				this.workerStart = this.spawnWorker().finally(() => {
					this.workerStart = null;
				});
			}
			const child = alive ?? (await this.workerStart);
			if (!child) throw new Error("Local embed worker unavailable");
			if (opts.signal?.aborted) throw abortReason(opts.signal);
			return await this.sendIpcRequest(child, type, payload, opts);
		} finally {
			this.inFlight = Math.max(0, this.inFlight - 1);
			if (this.inFlight === 0 && !this.disposed && this.worker) this.resetIdleTimer(true);
		}
	}

	private spawnWorker(): Promise<ChildProcess> {
		const manifest = this.manifest();
		const onnxFile = assertQuantizedOnnxFile(this.config.onnxFile ?? manifest.onnxFile);
		const rt = resolveLayaWorkerRuntime(this.config);
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			TEMP: process.env.TEMP,
			TMPDIR: process.env.TMPDIR,
			...collectHostNetworkEnv(),
			...rt.envOverrides,
			EMBED_MODEL_DIR: this.config.modelDir,
			EMBED_RUNTIME_DIR: this.config.runtimeDir,
			EMBED_ONNX_FILE: onnxFile,
			EMBED_DIMENSION: String(manifest.dimension),
			EMBED_MAX_LENGTH: String(manifest.maxLength),
			...(this.config.threads !== undefined ? { EMBED_THREADS: String(this.config.threads) } : {}),
			...(this.config.tokenizersEntry ? { EMBED_TOKENIZERS_ENTRY: this.config.tokenizersEntry } : {}),
		};
		const child = spawn(rt.execPath, [resolveEmbedWorkerScriptPath(this.config), "--worker"], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			env,
		});
		let stderrTail = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-1024);
		});
		return this.awaitWorkerReady(child, () => stderrTail);
	}

	private awaitWorkerReady(child: ChildProcess, getStderr: () => string): Promise<ChildProcess> {
		return new Promise<ChildProcess>((ok, failStart) => {
			let settled = false;
			const ms = this.config.startupTimeoutMs ?? 30_000;
			const fail = (reason: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const tail = getStderr().trim();
				failStart(new Error(tail ? `${reason}: ${tail}` : reason));
			};
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				fail(`Local embed worker startup timed out after ${ms}ms`);
			}, ms);
			child.on("message", (msg: WorkerMsg) => {
				if (!settled && msg?.type === "ready") {
					settled = true;
					clearTimeout(timer);
					this.worker = child;
					this.config.onStateChange?.("running");
					return ok(child);
				}
				if (!settled && msg?.type === "init_error")
					return fail(msg.error ?? "Local embed worker init failed");
				const entry = typeof msg?.id === "string" ? this.pending.get(msg.id) : undefined;
				if (!entry || typeof msg.id !== "string") return;
				this.pending.delete(msg.id);
				clearTimeout(entry.timer);
				msg.ok
					? entry.resolve(msg.result)
					: entry.reject(new Error(msg.error ?? "Local embed worker request failed"));
			});
			child.once("error", (err) => fail(`Failed to spawn local embed worker: ${err.message}`));
			child.once("exit", (code, signal) => {
				if (this.worker === child) {
					this.worker = null;
					this.resetIdleTimer(false);
					this.config.onStateChange?.("ready-idle");
				}
				const reason = `Local embed worker exited (code=${String(code)}, signal=${String(signal)})`;
				this.rejectPending(new Error(reason), (p) => p.child === child);
				if (!settled) fail(`Local embed worker exited before ready (code=${String(code)})`);
			});
		});
	}

	private sendIpcRequest(
		child: ChildProcess,
		type: string,
		payload: unknown,
		opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
	): Promise<unknown> {
		if (opts.signal?.aborted) return Promise.reject(abortReason(opts.signal));
		const id = `embed-${++this.seq}`;
		const ms = opts.timeoutMs ?? this.config.requestTimeoutMs ?? 30_000;
		const timeout = new Error(`Local embed worker request timed out after ${ms}ms`);
		return new Promise((ok, fail) => {
			const cancelOnWorker = () => {
				if (child.connected) child.send({ type: "cancel", payload: { taskId: id } }, () => undefined);
			};
			const onAbort = () => {
				cancelOnWorker();
				this.rejectPending(
					opts.signal ? abortReason(opts.signal) : new Error("Local embed worker request aborted"),
					(_, key) => key === id,
				);
			};
			const timer = setTimeout(() => {
				cancelOnWorker();
				this.rejectPending(timeout, (_, key) => key === id);
				if (this.worker === child) void this.stopWorker();
			}, ms);
			const wrap =
				<T>(fn: (v: T) => void) =>
				(v: T) => {
					opts.signal?.removeEventListener("abort", onAbort);
					fn(v);
				};
			this.pending.set(id, { child, resolve: wrap(ok), reject: wrap(fail), timer });
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			child.send({ id, type, payload }, (err) => err && this.rejectPending(err, (_, key) => key === id));
		});
	}

	private rejectPending(error: Error, match: (entry: Pending, id: string) => boolean): void {
		for (const [id, entry] of this.pending) {
			if (!match(entry, id)) continue;
			this.pending.delete(id);
			clearTimeout(entry.timer);
			entry.reject(error);
		}
	}

	private resetIdleTimer(schedule: boolean): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = null;
		const idleMs = this.config.idleTimeoutMs ?? 5 * 60 * 1000;
		if (!schedule || idleMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (this.inFlight === 0) void this.stopWorker();
		}, idleMs);
		this.idleTimer.unref?.();
	}

	async stopWorker(): Promise<void> {
		this.resetIdleTimer(false);
		if (this.workerStart) await this.workerStart.catch(() => undefined);
		const child = this.worker;
		this.worker = null;
		if (!child) return;
		this.config.onStateChange?.("ready-idle");
		this.rejectPending(new Error("Local embed worker stopped"), (p) => p.child === child);
		if (child.exitCode !== null || child.signalCode !== null) return;
		await new Promise<void>((done) => {
			const killTimer = setTimeout(() => done(void child.kill("SIGKILL")), 3_000);
			child.once("exit", () => done(void clearTimeout(killTimer)));
			if (child.connected) {
				child.send({ id: `shutdown-${++this.seq}`, type: "shutdown" }, (e) => e && child.kill("SIGTERM"));
			} else child.kill("SIGTERM");
		});
	}
}
