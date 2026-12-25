import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const CLASSIFY_PATHS = new Set(["/v1/systemone", "/v1/system_one", "/v1/classify"]);

export type LocalLayaRuntimeState = "ready-idle" | "running";
export type LocalLayaEndpoint = {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly modelId: string;
};
export type LocalLayaWarmupResult = {
	readonly ok: boolean;
	readonly latencyMs: number;
	readonly model: string;
	readonly error?: string;
};
export interface LocalLayaBridgeConfig {
	readonly modelDir: string;
	readonly runtimeDir: string;
	readonly modelId?: string;
	readonly onnxFile?: string;
	readonly idleTimeoutMs?: number;
	readonly requestTimeoutMs?: number;
	readonly startupTimeoutMs?: number;
	readonly threads?: number;
	readonly workerScriptPath?: string;
	readonly slotDir?: string;
	readonly nodeBinary?: string;
	readonly resourcesPath?: string;
	readonly isPackaged?: boolean;
	readonly tokenizersEntry?: string;
	readonly maxBodyBytes?: number;
	readonly onStateChange?: (state: LocalLayaRuntimeState) => void;
}
type WorkerMsg = { id?: string; type?: string; ok?: boolean; result?: unknown; error?: string };
type Pending = {
	readonly child: ChildProcess;
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const errMsg = (e: unknown, fb: string) => (e instanceof Error ? e.message : fb);
const workerKey = (c: LocalLayaBridgeConfig) =>
	[c.modelDir, c.runtimeDir, c.onnxFile, c.threads, c.workerScriptPath, c.nodeBinary, c.tokenizersEntry].join(
		"\0",
	);

import { resolveLayaWorkerRuntime, resolveLayaWorkerScriptPath } from "./worker-paths.js";

export { resolveLayaWorkerRuntime, resolveLayaWorkerScriptPath };

function bearerMatches(auth: string | undefined, expected: string): boolean {
	const m = auth ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
	if (!m?.[1]) return false;
	const a = Buffer.from(m[1], "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

// headersDistinct keeps every copy: req.headers.host silently drops repeated Host lines and
// joins repeated Sec-Fetch-Site lines with ", ", which would let a second copy slip past.
function isAllowedLoopbackHost(hosts: readonly string[] | undefined, port: number | null): boolean {
	if (hosts?.length !== 1 || port === null) return false;
	const normalized = hosts[0]?.toLowerCase();
	return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

const isCrossSiteFetch = (values: readonly string[] | undefined): boolean =>
	(values ?? []).some((v) => v.split(",").some((token) => token.trim().toLowerCase() === "cross-site"));

const writeJson = (res: ServerResponse, status: number, payload: unknown): void => {
	res
		.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
		.end(JSON.stringify(payload));
};

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.byteLength;
		if (total > maxBytes) {
			req.destroy();
			throw new Error("Request body too large");
		}
		chunks.push(buf);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export class LocalLayaBridge {
	private config: LocalLayaBridgeConfig;
	private readonly token = randomBytes(32).toString("hex");
	private server: Server | null = null;
	private boundPort: number | null = null;
	private serverStart: Promise<number> | null = null;
	private worker: ChildProcess | null = null;
	private workerStart: Promise<ChildProcess> | null = null;
	private readonly pending = new Map<string, Pending>();
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private inFlight = 0;
	private seq = 0;
	private disposed = false;

	constructor(config: LocalLayaBridgeConfig) {
		this.config = { ...config };
	}
	getRuntimeState = (): LocalLayaRuntimeState => (this.worker || this.workerStart ? "running" : "ready-idle");
	getWorkerPid = (): number | null => this.worker?.pid ?? null;
	async getEndpoint(): Promise<LocalLayaEndpoint> {
		if (this.disposed) throw new Error("LocalLayaBridge has been disposed");
		if (!this.serverStart) {
			this.serverStart = new Promise<number>((ok, fail) => {
				const srv = createServer((req, res) => void this.handleHttp(req, res));
				srv.once("error", (err) => {
					this.serverStart = null;
					fail(err);
				});
				srv.listen(0, "127.0.0.1", () => {
					const addr = srv.address();
					if (addr && typeof addr !== "string") {
						this.server = srv;
						this.boundPort = addr.port;
						return ok(addr.port);
					}
					srv.close();
					this.serverStart = null;
					fail(new Error("Bind failed"));
				});
			});
		}
		const port = await this.serverStart;
		return {
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: this.token,
			modelId: this.config.modelId ?? "drone-laya-zh-en-v1",
		};
	}
	async testWarmup(): Promise<LocalLayaWarmupResult> {
		const model = this.config.modelId ?? "drone-laya-zh-en-v1";
		const t0 = performance.now();
		const error = await this.runWorkerTask("ping", undefined).then(
			() => undefined,
			(err: unknown) => errMsg(err, String(err)),
		);
		const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
		return error === undefined ? { ok: true, latencyMs, model } : { ok: false, latencyMs, model, error };
	}
	async reconfigure(patch: Partial<LocalLayaBridgeConfig>): Promise<void> {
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
		this.boundPort = null;
		if (srv) await new Promise<void>((done) => srv.close(() => done()));
	}
	private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (!LOOPBACK.has(req.socket.remoteAddress ?? ""))
			return writeJson(res, 403, { error: { message: "Forbidden" } });
		if (
			!isAllowedLoopbackHost(req.headersDistinct.host, this.boundPort) ||
			isCrossSiteFetch(req.headersDistinct["sec-fetch-site"])
		)
			return writeJson(res, 403, { error: { message: "Forbidden" } });
		if (!bearerMatches(req.headers.authorization, this.token))
			return writeJson(res, 401, { error: { message: "Unauthorized" } });
		const pathname = (req.url ?? "/").split("?")[0] ?? "/";
		const modelId = this.config.modelId ?? "drone-laya-zh-en-v1";
		if (req.method === "GET" && pathname === "/v1/models") {
			const data = [{ id: modelId, object: "model", owned_by: "laya-local" }];
			return writeJson(res, 200, { object: "list", data });
		}
		if (req.method !== "POST" || !CLASSIFY_PATHS.has(pathname))
			return writeJson(res, 404, { error: { message: "Not found" } });
		try {
			const parsed = await readJsonBody(req, this.config.maxBodyBytes ?? 1024 * 1024);
			if (!isRecord(parsed) || !("state" in parsed) || !isRecord(parsed.questions)) {
				return writeJson(res, 400, { error: { message: "Expected JSON body with state and questions" } });
			}
			const raw = await this.runWorkerTask("predict", { state: parsed.state, questions: parsed.questions });
			const answers = isRecord(raw) && isRecord(raw.answers) ? raw.answers : {};
			writeJson(res, 200, { id: `laya-${randomBytes(6).toString("hex")}`, model: modelId, answers });
		} catch (err) {
			const msg = errMsg(err, "Local Laya inference failed");
			let code = 500;
			if (err instanceof SyntaxError) code = 400;
			else if (msg.includes("too large")) code = 413;
			else if (msg.includes("timed out")) code = 504;
			writeJson(res, code, { error: { message: msg } });
		}
	}
	private async runWorkerTask(type: "predict" | "ping", payload: unknown): Promise<unknown> {
		if (this.disposed) throw new Error("LocalLayaBridge has been disposed");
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
			if (!child) throw new Error("Laya worker unavailable");
			return await this.sendIpcRequest(child, type, payload);
		} finally {
			this.inFlight = Math.max(0, this.inFlight - 1);
			if (this.inFlight === 0 && !this.disposed && this.worker) this.resetIdleTimer(true);
		}
	}
	private spawnWorker(): Promise<ChildProcess> {
		const rt = resolveLayaWorkerRuntime(this.config);
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			TEMP: process.env.TEMP,
			TMPDIR: process.env.TMPDIR,
			...rt.envOverrides,
			LAYA_MODEL_DIR: this.config.modelDir,
			LAYA_RUNTIME_DIR: this.config.runtimeDir,
			LAYA_ONNX_FILE: this.config.onnxFile ?? "laya.fp16.onnx",
			...(this.config.threads !== undefined ? { LAYA_THREADS: String(this.config.threads) } : {}),
			...(this.config.tokenizersEntry ? { LAYA_TOKENIZERS_ENTRY: this.config.tokenizersEntry } : {}),
		};
		const child = spawn(rt.execPath, [resolveLayaWorkerScriptPath(this.config), "--worker"], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			env,
		});
		let stderrTail = "";
		child.stderr?.on("data", (c: Buffer) => {
			stderrTail = `${stderrTail}${c.toString("utf8")}`.slice(-1024);
		});
		return new Promise<ChildProcess>((ok, failStart) => {
			let settled = false;
			const ms = this.config.startupTimeoutMs ?? 30_000;
			const fail = (reason: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				failStart(new Error(stderrTail.trim() ? `${reason}: ${stderrTail.trim()}` : reason));
			};
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				fail(`Laya worker startup timed out after ${ms}ms`);
			}, ms);
			child.on("message", (msg: WorkerMsg) => {
				if (!settled && msg?.type === "ready") {
					settled = true;
					clearTimeout(timer);
					this.worker = child;
					this.config.onStateChange?.("running");
					return ok(child);
				}
				if (!settled && msg?.type === "init_error") return fail(msg.error ?? "Laya worker init failed");
				const entry = typeof msg?.id === "string" ? this.pending.get(msg.id) : undefined;
				if (!entry || typeof msg.id !== "string") return;
				this.pending.delete(msg.id);
				clearTimeout(entry.timer);
				msg.ok
					? entry.resolve(msg.result)
					: entry.reject(new Error(msg.error ?? "Laya worker request failed"));
			});
			child.once("error", (err) => fail(`Failed to spawn Laya worker: ${err.message}`));
			child.once("exit", (code, signal) => {
				if (this.worker === child) {
					this.worker = null;
					this.resetIdleTimer(false);
					this.config.onStateChange?.("ready-idle");
				}
				const reason = `Laya worker exited (code=${String(code)}, signal=${String(signal)})`;
				this.rejectPending(new Error(reason), (p) => p.child === child);
				if (!settled) fail(`Laya worker exited before ready (code=${String(code)})`);
			});
		});
	}
	private sendIpcRequest(child: ChildProcess, type: string, payload: unknown): Promise<unknown> {
		const id = `req-${++this.seq}`;
		const ms = this.config.requestTimeoutMs ?? 30_000;
		const timeout = new Error(`Laya worker request timed out after ${ms}ms`);
		return new Promise((ok, fail) => {
			const timer = setTimeout(() => {
				this.rejectPending(timeout, (_, key) => key === id);
				if (this.worker === child) void this.stopWorker();
			}, ms);
			this.pending.set(id, { child, resolve: ok, reject: fail, timer });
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
		// A booting worker would otherwise become `this.worker` after dispose and leak; stale exits only
		// reject their own requests (rejectPending by child), never a successor's.
		if (this.workerStart) await this.workerStart.catch(() => undefined);
		const child = this.worker;
		this.worker = null;
		if (!child) return;
		this.config.onStateChange?.("ready-idle");
		this.rejectPending(new Error("Laya worker stopped"), (p) => p.child === child);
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
