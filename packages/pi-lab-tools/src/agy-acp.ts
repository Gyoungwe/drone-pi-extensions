import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { prepareAgyAcp, registerAcpCleanup } from "./agy-launch.js";
import {
	type AcpPromptPart,
	type AcpSessionState,
	type AcpTurnCallbacks,
	type AcpUsage,
	AgyDiagnosticError,
	type AgyErrorStage,
	classifyAgyErrorKind,
	isRetryableKind,
} from "./agy-usage.js";

export type { AcpPromptPart, AcpSessionState, AcpTurnCallbacks, AcpUsage };
export type AcpPool = ReturnType<typeof createAcpPool>;
type AcpSession = Awaited<ReturnType<typeof createAcpSession>>;
type JsonMap = Record<string, unknown>;
type PendingRpc = { resolve: (value: JsonMap) => void; reject: (error: Error) => void; stage: AgyErrorStage };
type ActiveTurn = { requestId: number; sessionId: string; callbacks: AcpTurnCallbacks };
type RpcError = { code?: number; message?: string; data?: unknown };
type RpcMessage = {
	id?: number | string;
	method?: string;
	params?: JsonMap;
	result?: JsonMap;
	error?: RpcError;
};
type ConfigOpt = { id?: string; options?: Array<{ value?: string }> };
type RpcTransport = ReturnType<typeof createRpcTransport>;

const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const HANDSHAKE_TIMEOUT_MS = 30_000;
const CANCEL_KILL_GRACE_MS = 1_500;

function asRecord(value: unknown): JsonMap | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : undefined;
}
function formatRpcError(err: RpcError, stderr: string, stage: AgyErrorStage) {
	const parts = [err.message, typeof err.data === "string" ? err.data : undefined, stderr.trim()].filter(
		(part): part is string => Boolean(part),
	);
	const message = parts.join(": ") || `ACP error ${err.code ?? "unknown"}`;
	const kind = classifyAgyErrorKind(message, err.code);
	return new AgyDiagnosticError(message, {
		stage,
		kind,
		rpcCode: err.code,
		retryable: isRetryableKind(kind),
	});
}

function dispatchSessionUpdate(params: JsonMap | undefined, active: ActiveTurn | undefined) {
	if (!active) return;
	if (typeof params?.sessionId === "string" && params.sessionId !== active.sessionId) return;
	if (typeof params?.requestId === "number" && params.requestId !== active.requestId) return;
	const update = asRecord(params?.update);
	const kind = update?.sessionUpdate;
	const text = asRecord(update?.content)?.text;
	if (kind === "agent_thought_chunk" && typeof text === "string" && text) active.callbacks.onThought(text);
	else if (kind === "agent_message_chunk" && typeof text === "string" && text) active.callbacks.onText(text);
	else if (kind === "usage_update") {
		const turnUsage = asRecord(asRecord(asRecord(update?._meta)?.antigravity)?.turnUsage);
		if (turnUsage) active.callbacks.onUsage(turnUsage as AcpUsage);
	}
}

function bindRpcReader(
	proc: ChildProcessWithoutNullStreams,
	pending: Map<number, PendingRpc>,
	getStderr: () => string,
	getActive: () => ActiveTurn | undefined,
	writeJson: (payload: JsonMap) => void,
) {
	const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
	rl.on("line", (line) => {
		if (!line.trim()) return;
		let msg: RpcMessage;
		try {
			msg = JSON.parse(line) as RpcMessage;
		} catch {
			return;
		}
		if (msg.id !== undefined && typeof msg.method === "string") {
			// Pure inference boundary: deny any server-initiated permission or tool request.
			const error = { code: -32000, message: "Permission denied: pi-model is inference-only" };
			try {
				writeJson({ jsonrpc: "2.0", id: msg.id, error });
			} catch {
				// Process already closing.
			}
			return;
		}
		if (typeof msg.id === "number" && pending.has(msg.id)) {
			const waiter = pending.get(msg.id);
			pending.delete(msg.id);
			if (msg.error) waiter?.reject(formatRpcError(msg.error, getStderr(), waiter.stage));
			else waiter?.resolve(asRecord(msg.result) ?? {});
			return;
		}
		if (msg.method === "session/update") dispatchSessionUpdate(msg.params, getActive());
	});
	return rl;
}

function sendRpcRequest(
	pending: Map<number, PendingRpc>,
	id: number,
	method: string,
	params: JsonMap,
	stage: AgyErrorStage,
	writeJson: (payload: JsonMap) => void,
) {
	return new Promise<JsonMap>((resolve, reject) => {
		pending.set(id, { resolve, reject, stage });
		try {
			writeJson({ jsonrpc: "2.0", id, method, params });
		} catch (error) {
			pending.delete(id);
			reject(error instanceof Error ? error : Error(String(error)));
		}
	});
}

function killWithFallback(proc: ChildProcessWithoutNullStreams) {
	if (proc.exitCode !== null) return;
	proc.kill();
	setTimeout(() => {
		if (proc.exitCode === null) proc.kill("SIGKILL");
	}, CANCEL_KILL_GRACE_MS).unref();
}

function attachProcEvents(
	proc: ChildProcessWithoutNullStreams,
	state: { stderr: string },
	rejectPending: (reason: Error) => void,
	close: () => Promise<void>,
) {
	proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		state.stderr = (state.stderr + chunk).slice(-4096);
	});
	proc.stdin.on("error", () => void close());
	proc.on("error", (err) => {
		rejectPending(err);
		void close();
	});
	proc.on("close", (code) => {
		rejectPending(Error(state.stderr || `ACP process exited with code ${code ?? "null"}`));
		void close();
	});
}

function createRpcTransport(
	proc: ChildProcessWithoutNullStreams,
	cwd: string,
	idleTimeoutMs: number,
	onClose: () => void,
) {
	const pending = new Map<number, PendingRpc>();
	const state = {
		nextId: 1,
		stderr: "",
		closed: false,
		active: undefined as ActiveTurn | undefined,
		idleTimer: undefined as ReturnType<typeof setTimeout> | undefined,
	};
	const clearIdle = () => {
		if (state.idleTimer) clearTimeout(state.idleTimer);
		state.idleTimer = undefined;
	};
	const unregisterCleanup = registerAcpCleanup(proc, cwd, clearIdle);
	const writeJson = (payload: JsonMap) => {
		if (state.closed || proc.exitCode !== null) throw Error(state.stderr || "ACP process closed");
		proc.stdin.write(`${JSON.stringify(payload)}\n`);
	};
	const rejectPending = (reason: Error) => {
		for (const [, waiter] of pending) waiter.reject(reason);
		pending.clear();
	};
	const close = async () => {
		if (state.closed) return;
		state.closed = true;
		clearIdle();
		unregisterCleanup();
		onClose();
		rejectPending(Error(state.stderr || "ACP session closed"));
		rl.close();
		proc.stdin.end();
		killWithFallback(proc);
		await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
	};
	attachProcEvents(proc, state, rejectPending, close);
	const rl = bindRpcReader(
		proc,
		pending,
		() => state.stderr,
		() => state.active,
		writeJson,
	);
	return {
		get alive() {
			return !state.closed && proc.exitCode === null;
		},
		setActive: (active: ActiveTurn | undefined) => {
			state.active = active;
		},
		clearActive: (requestId: number) => {
			if (state.active?.requestId === requestId) state.active = undefined;
		},
		allocId: () => state.nextId++,
		notify: (method: string, params: JsonMap) => writeJson({ jsonrpc: "2.0", method, params }),
		request: (method: string, params: JsonMap, stage: AgyErrorStage = "handshake", explicitId?: number) =>
			sendRpcRequest(pending, explicitId ?? state.nextId++, method, params, stage, writeJson),
		clearIdle,
		touch: () => {
			clearIdle();
			if (state.closed) return;
			state.idleTimer = setTimeout(() => void close(), idleTimeoutMs);
			state.idleTimer.unref();
		},
		close,
	};
}

async function handshakeAcpSession(rpc: RpcTransport, cwd: string, modelId: string, reasoning?: string) {
	const init = await rpc.request("initialize", {
		protocolVersion: 1,
		clientCapabilities: {},
		clientInfo: { name: "pi-lab-tools", version: "0.5.0" },
	});
	const supportsImage = asRecord(asRecord(init.agentCapabilities)?.promptCapabilities)?.image === true;
	const created = await rpc.request("session/new", { cwd, mcpServers: [] });
	const sessionId = typeof created.sessionId === "string" ? created.sessionId : "";
	if (!sessionId) throw Error("ACP session/new missing sessionId");
	if (modelId !== "default") await rpc.request("session/set_model", { sessionId, modelId });
	if (reasoning && !/-(?:low|medium|high|xhigh|max|none)$/u.test(modelId)) {
		const value = reasoning === "minimal" ? "low" : reasoning === "max" ? "xhigh" : reasoning;
		const opts = Array.isArray(created.configOptions) ? (created.configOptions as ConfigOpt[]) : undefined;
		if (opts?.find((o) => o.id === "thought_level")?.options?.some((o) => o.value === value))
			await rpc.request("session/set_config_option", { sessionId, configId: "thought_level", value });
	}
	return { sessionId, supportsImage };
}

async function runPromptTurn(
	rpc: RpcTransport,
	sessionId: string,
	parts: AcpPromptPart[],
	callbacks: AcpTurnCallbacks,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	rpc.clearIdle();
	const requestId = rpc.allocId();
	rpc.setActive({ requestId, sessionId, callbacks });
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => {
		// Immediately detach active stream callbacks so late chunks cannot pollute the next turn.
		rpc.clearActive(requestId);
		try {
			rpc.notify("session/cancel", { sessionId });
		} catch {
			// Best-effort cancel notification before forced kill.
		}
		killTimer = setTimeout(() => void rpc.close(), CANCEL_KILL_GRACE_MS);
		killTimer.unref();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const res = await rpc.request("session/prompt", { sessionId, prompt: parts }, "prompt", requestId);
		const usage = asRecord(res.usage);
		if (usage) callbacks.onUsage(usage as AcpUsage);
		return typeof res.stopReason === "string" ? res.stopReason : "end_turn";
	} finally {
		if (killTimer) clearTimeout(killTimer);
		signal?.removeEventListener("abort", onAbort);
		rpc.clearActive(requestId);
	}
}

async function handshakeWithGuard(
	rpc: RpcTransport,
	cwd: string,
	modelId: string,
	reasoning: string | undefined,
	signal?: AbortSignal,
) {
	const onAbort = () => void rpc.close();
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => void rpc.close(), HANDSHAKE_TIMEOUT_MS);
	timer.unref();
	try {
		return await handshakeAcpSession(rpc, cwd, modelId, reasoning);
	} catch (error) {
		await rpc.close();
		if (signal?.aborted) {
			throw new AgyDiagnosticError("ACP handshake cancelled", {
				stage: "handshake",
				kind: "cancel",
				retryable: false,
			});
		}
		throw error;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

async function createAcpSession(
	bin: string,
	env: NodeJS.ProcessEnv,
	modelId: string,
	reasoning: string | undefined,
	idleTimeoutMs: number,
	onClose: () => void,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const cwd = await mkdtemp(join(tmpdir(), "pi-agy-acp-"));
	const proc = await prepareAgyAcp(cwd)
		.then((args) =>
			spawn(bin, args, {
				cwd,
				env,
				stdio: "pipe",
				...(process.platform === "win32" ? { windowsHide: true } : {}),
			}),
		)
		.catch(async (error) => {
			await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		});
	const rpc = createRpcTransport(proc, cwd, idleTimeoutMs, onClose);
	const meta = await handshakeWithGuard(rpc, cwd, modelId, reasoning, signal);
	rpc.touch();
	const state: AcpSessionState = {
		lastInstructionsHash: undefined,
		lastToolsHash: undefined,
		lastMessageCount: 0,
		lastTotalTokens: 0,
		lastToolCount: 0,
	};
	return {
		...meta,
		state,
		get alive() {
			return rpc.alive;
		},
		prompt: (parts: AcpPromptPart[], callbacks: AcpTurnCallbacks, turnSignal?: AbortSignal) =>
			runPromptTurn(rpc, meta.sessionId, parts, callbacks, turnSignal),
		touch: rpc.touch,
		close: rpc.close,
	};
}

export function createAcpPool(bin: string, env: NodeJS.ProcessEnv, options?: { idleTimeoutMs?: number }) {
	const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
	const sessions = new Map<string, AcpSession>();
	return {
		async acquire(
			key: string | undefined,
			expected: string | undefined,
			modelId: string,
			reasoning?: string,
			shouldRotate?: (state: AcpSessionState) => boolean,
			signal?: AbortSignal,
		) {
			signal?.throwIfAborted();
			const existing = key ? sessions.get(key) : undefined;
			if (key) sessions.delete(key);
			if (existing?.alive && expected && existing.sessionId === expected && !shouldRotate?.(existing.state))
				return { session: existing, resumed: true };
			if (existing) await existing.close();
			let session: AcpSession | undefined;
			const onClose = () => {
				if (key && session && sessions.get(key) === session) sessions.delete(key);
			};
			session = await createAcpSession(bin, env, modelId, reasoning, idleTimeoutMs, onClose, signal);
			return { session, resumed: false };
		},
		async release(key: string | undefined, session: AcpSession, keep: boolean) {
			if (!keep || !key || !session.alive) return await session.close();
			const displaced = sessions.get(key);
			if (displaced && displaced !== session) await displaced.close();
			sessions.set(key, session);
			session.touch();
		},
		dispose: async () => {
			const list = [...sessions.values()];
			sessions.clear();
			await Promise.all(list.map((s) => s.close()));
		},
	};
}
