import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Tool,
} from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
	type AcpPool,
	type AcpPromptPart,
	type AcpSessionState,
	type AcpUsage,
	createAcpPool,
} from "./agy-acp.js";
import { validateToolFrame } from "./agy-frame-guard.js";
import {
	applyAcpUsage,
	applyLegacyUsage,
	diagnostic,
	PI_TOOL_RECOVERY_PROMPT,
	prepareAgy,
} from "./agy-launch.js";
import {
	flushLimit,
	isRecoverablePiToolError,
	type ParsedToolCall,
	PI_TOOL_OPEN,
	parseToolCalls,
	stripProtocolStutter,
} from "./agy-tool-parse.js";
import {
	ACP_ROTATE_CONTEXT_TOKENS,
	AgyDiagnosticError,
	buildAcpPrompt,
	createInitialMessage,
	estimateActiveContextTokens,
	evaluateAcpRotation,
} from "./agy-usage.js";

export { ACP_ROTATE_CONTEXT_TOKENS, diagnostic };

type Stream = NonNullable<ProviderConfig["streamSimple"]>;
type Request = Parameters<Stream>;
const marker = PI_TOOL_OPEN;

export interface AgyStreamOptions {
	acp?: boolean;
	idleTimeoutMs?: number;
}

function block(stream: AssistantMessageEventStream, partial: AssistantMessage, type: "text" | "thinking") {
	const contentIndex = partial.content.length;
	const item = type === "text" ? { type, text: "" } : { type, thinking: "" };
	partial.content.push(item);
	stream.push({ type: `${type}_start`, contentIndex, partial });
	let content = "";
	return {
		append(delta: string) {
			content += delta;
			if (item.type === "text") item.text = content;
			else item.thinking = content;
			stream.push({ type: `${type}_delta`, contentIndex, delta, partial });
		},
		end() {
			stream.push({ type: `${type}_end`, contentIndex, content, partial });
		},
	};
}

function emitToolCalls(
	stream: AssistantMessageEventStream,
	partial: AssistantMessage,
	calls: ParsedToolCall[],
) {
	for (const call of calls) {
		const contentIndex = partial.content.length;
		const toolCall = { type: "toolCall" as const, id: randomUUID(), name: call.name, arguments: {} };
		partial.content.push(toolCall);
		stream.push({ type: "toolcall_start", contentIndex, partial });
		toolCall.arguments = call.arguments as typeof toolCall.arguments;
		stream.push({ type: "toolcall_delta", delta: JSON.stringify(call.arguments), contentIndex, partial });
		stream.push({ type: "toolcall_end", toolCall, contentIndex, partial });
	}
	partial.stopReason = "toolUse";
}

interface Frame {
	event: string;
	conversation_id?: string;
	text_delta?: string | { text?: string; delta?: string };
	thinking_delta?: string;
	step_update?: { thinking?: string; step_type?: string; text_delta?: string };
	result?: {
		status: string;
		response?: string;
		error?: string;
		conversation_id?: string;
		usage?: Record<string, number>;
	};
}

function assertNonEmptyText(text: string, stopReason?: string) {
	if (text.trim()) return;
	if (stopReason === "max_tokens" || stopReason === "length") {
		throw new AgyDiagnosticError("truncated_pi_tool: max_tokens with empty text", {
			stage: "parse",
			kind: "truncated",
			retryable: true,
			stopReason,
		});
	}
	throw Error("empty result");
}

function resolveToolCalls(text: string, tools: Tool[]) {
	const parsed = parseToolCalls(text, tools);
	const validated = validateToolFrame(parsed, text);
	if (validated.calls.length > 0) return { calls: validated.calls, prose: parsed.prose };
	if (text.trimStart().startsWith(marker)) throw Error(`invalid_pi_tool: ${text.slice(0, 120)}`);
	return null;
}

function decoder(stream: AssistantMessageEventStream, msg: AssistantMessage, tools: Tool[]) {
	let active: ReturnType<typeof block> | undefined;
	let kind: string | undefined;
	let pending = "";
	let sent = 0;
	let committedToolCalls = false;
	let result: Frame["result"];
	const append = (type: "text" | "thinking", delta: string) => {
		if (!delta) return;
		if (type !== kind) {
			active?.end();
			active = block(stream, msg, type);
			kind = type;
		}
		active?.append(delta);
	};
	const pushText = (delta: string) => {
		if (!delta) return;
		pending += delta;
		const end = flushLimit(pending, sent);
		if (end > sent) {
			append("text", pending.slice(sent, end));
			sent = end;
		}
	};
	const finalizeText = (fallbackText: string, stopReason?: string) => {
		const text = pending || fallbackText;
		assertNonEmptyText(text, stopReason);
		const found = resolveToolCalls(text, tools);
		if (found) {
			const cleanProse = sent === 0 ? stripProtocolStutter(found.prose) : found.prose;
			if (sent === 0 && cleanProse) append("text", cleanProse);
			active?.end();
			committedToolCalls = true;
			emitToolCalls(stream, msg, found.calls);
			return;
		}
		const rawRest = pending ? pending.slice(sent) : text;
		const rest = sent === 0 ? stripProtocolStutter(rawRest) : rawRest;
		if (rest) append("text", rest);
		active?.end();
	};
	return {
		pushThought: (delta: string) => append("thinking", delta),
		pushText,
		hasStreamedVisibleText: () => sent > 0 && pending.slice(0, sent).trim().length > 0,
		hasCommittedToolCalls: () => committedToolCalls,
		resetText: () => {
			pending = "";
			sent = 0;
		},
		finishAcp: (stopReason?: string) => finalizeText("", stopReason),
		accept(frame: Frame) {
			if (frame.conversation_id) msg.responseId = frame.conversation_id;
			if (frame.result) result = frame.result;
			const thought = frame.thinking_delta ?? frame.step_update?.thinking;
			if (typeof thought === "string") append("thinking", thought);
			const step = frame.step_update;
			const raw = frame.text_delta ?? (step?.step_type === "agent_response" ? step.text_delta : undefined);
			const delta = typeof raw === "string" ? raw : (raw?.text ?? raw?.delta);
			if (typeof delta === "string") pushText(delta);
		},
		finish(stderr: string) {
			if (result?.status !== "SUCCESS") throw Error(result?.error || stderr);
			msg.responseId = result.conversation_id ?? msg.responseId;
			applyLegacyUsage(msg, result.usage);
			finalizeText(result.response || "");
		},
	};
}

async function promptAcpWithRecovery(
	session: Awaited<ReturnType<AcpPool["acquire"]>>["session"],
	parts: AcpPromptPart[],
	msg: AssistantMessage,
	output: ReturnType<typeof decoder>,
	signal: AbortSignal | undefined,
) {
	const callbacks = {
		onThought: (delta: string) => output.pushThought(delta),
		onText: (delta: string) => output.pushText(delta),
		onUsage: (usage: AcpUsage) => applyAcpUsage(msg, usage),
	};
	for (let attempt = 0; ; attempt++) {
		const turnParts = attempt === 0 ? parts : [{ type: "text" as const, text: PI_TOOL_RECOVERY_PROMPT }];
		const stopReason = await session.prompt(turnParts, callbacks, signal);
		if (stopReason === "cancelled" || signal?.aborted) {
			throw new AgyDiagnosticError("ACP turn cancelled", {
				stage: "prompt",
				kind: "cancel",
				retryable: false,
				stopReason,
			});
		}
		try {
			output.finishAcp(stopReason);
			return;
		} catch (err) {
			const retryable =
				attempt === 0 &&
				!signal?.aborted &&
				!output.hasStreamedVisibleText() &&
				!output.hasCommittedToolCalls() &&
				isRecoverablePiToolError(err);
			if (!retryable) throw err;
			output.resetText();
			Object.assign(msg.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
			delete (msg.usage as { reasoning?: number }).reasoning;
		}
	}
}

async function runAcp(
	pool: AcpPool,
	key: string | undefined,
	expectedSessionId: string | undefined,
	request: Request,
	msg: AssistantMessage,
	output: ReturnType<typeof decoder>,
) {
	const [model, { messages }, options] = request;
	options?.signal?.throwIfAborted();
	const currentTools = getCurrentTools(messages);
	let rotationReason: string | undefined;
	const shouldRotate = (s: AcpSessionState) => {
		const decision = evaluateAcpRotation(s, messages.length, currentTools.length);
		rotationReason = decision.reason;
		return decision.rotate;
	};
	const { session, resumed } = await pool.acquire(
		key,
		expectedSessionId,
		model.id,
		options?.reasoning,
		shouldRotate,
		options?.signal,
	);
	let keep = false;
	try {
		const { parts, instructionsHash, toolsHash } = buildAcpPrompt(
			messages,
			resumed,
			session.supportsImage,
			session.state,
		);
		const payload = { method: "session/prompt", params: { sessionId: session.sessionId, prompt: parts } };
		await options?.onPayload?.(payload, model);
		await options?.onResponse?.({ status: 200, headers: {} }, model);
		msg.responseId = session.sessionId;
		await promptAcpWithRecovery(session, parts, msg, output, options?.signal);
		const snapshot = estimateActiveContextTokens(msg.usage);
		Object.assign(session.state, {
			lastInstructionsHash: instructionsHash,
			lastToolsHash: toolsHash,
			lastMessageCount: messages.length,
			lastTotalTokens: snapshot.tokens,
			lastToolCount: currentTools.length,
			lastUsageBasis: snapshot.basis,
			...(rotationReason ? { lastRotationReason: rotationReason } : {}),
		});
		keep = true;
	} finally {
		await pool.release(key, session, keep && !options?.signal?.aborted);
	}
}

async function runLegacy(
	bin: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	request: Request,
	resume: string | undefined,
	output: ReturnType<typeof decoder>,
) {
	const [model, { messages }, options] = request;
	const tools = getCurrentTools(messages);
	const start = resume ? messages.findLastIndex((m) => m.role === "assistant") + 1 : 0;
	const prompt = JSON.stringify({
		instructions: getCurrentSystemPrompt(messages),
		tools,
		messages: messages.slice(start).filter((m) => m.role !== "system"),
	});
	const payload = { event: "user", message: { role: "user", content: prompt } };
	const input = (await options?.onPayload?.(payload, model)) ?? payload;
	const args = await prepareAgy(cwd);
	if (model.id !== "default") args.push("--model", model.id);
	if (options?.reasoning && !/-(?:low|medium|high|xhigh|max|none)$/u.test(model.id))
		args.push("--effort", options.reasoning === "minimal" ? "low" : options.reasoning);
	if (resume) args.push("--conversation", resume);
	options?.signal?.throwIfAborted();
	const child = spawn(bin, args, {
		cwd,
		env,
		signal: options?.signal,
		stdio: "pipe",
		...(process.platform === "win32" ? { windowsHide: true } : {}),
	});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (s) => {
		stderr = (stderr + s).slice(-4096);
	});
	child.stdin.on("error", () => child.kill());
	const closed = once(child, "close").catch(() => [1]);
	try {
		child.stdin.end(`${JSON.stringify(input)}\n`);
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		await options?.onResponse?.({ status: 200, headers: {} }, model);
		for await (const line of lines) {
			if (!line.trim()) continue;
			const frame: Frame = JSON.parse(line);
			output.accept(frame);
		}
		const [code] = await closed;
		output.finish(stderr);
		if (code !== 0) throw Error(stderr);
	} finally {
		if (child.exitCode === null) child.kill();
		await closed;
	}
}

export function agyStream(bin: string, env: NodeJS.ProcessEnv, config?: AgyStreamOptions): Stream {
	const sessions = new Map<string, string>();
	const pool = config?.acp ? createAcpPool(bin, env, { idleTimeoutMs: config.idleTimeoutMs }) : undefined;
	return (...request) => {
		const [model, { messages }, options] = request;
		const stream = createAssistantMessageEventStream();
		const msg = createInitialMessage(model);
		stream.push({ type: "start", partial: msg });
		const key = options?.sessionId && JSON.stringify([options.sessionId, model.id, options.reasoning ?? ""]);
		const previous = messages.findLast((m) => m.role === "assistant");
		const resume = key && previous?.responseId === sessions.get(key) ? previous?.responseId : undefined;
		if (key) sessions.delete(key);
		void (async () => {
			const out = decoder(stream, msg, getCurrentTools(messages));
			if (pool) {
				await runAcp(pool, key, resume, request, msg, out);
			} else {
				const cwd = await mkdtemp(join(tmpdir(), "pi-agy-"));
				try {
					await runLegacy(bin, env, cwd, request, resume, out);
				} finally {
					await rm(cwd, { recursive: true, force: true });
				}
			}
			if (key && msg.responseId) sessions.set(key, msg.responseId);
			stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
		})().catch((error) => {
			const isCancel =
				Boolean(options?.signal?.aborted) || (error instanceof AgyDiagnosticError && error.kind === "cancel");
			const reason = isCancel ? "aborted" : "error";
			msg.stopReason = reason;
			msg.errorMessage = reason === "aborted" ? "已取消" : diagnostic(error);
			stream.push({ type: "error", reason, error: msg });
		});
		return stream;
	};
}
