import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
	type Message,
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
import { prepareAgy } from "./agy-launch.js";
import {
	flushLimit,
	type ParsedToolCall,
	PI_TOOL_OPEN,
	parseToolCalls,
	stripProtocolStutter,
} from "./agy-tool-parse.js";

type Stream = NonNullable<ProviderConfig["streamSimple"]>;
type Request = Parameters<Stream>;
const marker = PI_TOOL_OPEN;
export const ACP_ROTATE_CONTEXT_TOKENS = 320_000;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export interface AgyStreamOptions {
	acp?: boolean;
	idleTimeoutMs?: number;
}

export function diagnostic(message: string) {
	if (/truncated_pi_tool/iu.test(message))
		return "Antigravity 单次工具调用内容过长被截断，请发「继续」让助手分段写入。";
	if (/invalid_pi_tool/iu.test(message))
		return "Antigravity 返回的工具调用格式异常，请点重试或发「继续」恢复。";
	if (/empty result/iu.test(message)) return "Antigravity 本轮未返回内容，请点重试或发「继续」恢复。";
	if (/quota|credits balance|429|resource.exhausted|rate.limit|usage limit/iu.test(message))
		return "Antigravity 额度不足或已达上限，请用 agy usage 查看恢复时间。";
	if (/login|log in|auth|sign.in|credential|401|onboard/iu.test(message))
		return "Antigravity 尚未登录或授权已过期，请运行 agy login 或在提供商设置中重新登录。";
	return "Antigravity CLI 请求失败，请检查 agy 版本、网络与登录状态。";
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

function applyAcpUsage(msg: AssistantMessage, usage: AcpUsage) {
	const input = usage.inputTokens ?? msg.usage.input;
	const output = usage.outputTokens ?? msg.usage.output;
	Object.assign(msg.usage, {
		input,
		output,
		cacheRead: usage.cachedReadTokens ?? msg.usage.cacheRead,
		cacheWrite: usage.cachedWriteTokens ?? msg.usage.cacheWrite,
		totalTokens: usage.totalTokens ?? input + output,
		...(typeof usage.thoughtTokens === "number" ? { reasoning: usage.thoughtTokens } : {}),
	});
}

function applyLegacyUsage(msg: AssistantMessage, usage: Record<string, number> | undefined) {
	if (!usage) return;
	Object.assign(msg.usage, {
		input: usage.input_tokens ?? 0,
		output: usage.output_tokens ?? 0,
		cacheRead: usage.cache_read_tokens ?? 0,
		totalTokens: usage.total_tokens ?? 0,
		reasoning: usage.thinking_tokens ?? 0,
	});
}

function decoder(stream: AssistantMessageEventStream, msg: AssistantMessage, tools: Tool[]) {
	let active: ReturnType<typeof block> | undefined;
	let kind: string | undefined;
	let pending = "";
	let sent = 0;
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
	const finalizeText = (fallbackText: string) => {
		const text = pending || fallbackText;
		if (!text.trim()) throw Error("empty result");
		const { calls, invalid, prose, truncated } = parseToolCalls(text, tools);
		if (calls.length > 0) {
			const cleanProse = sent === 0 ? stripProtocolStutter(prose) : prose;
			if (sent === 0 && cleanProse) append("text", cleanProse);
			active?.end();
			emitToolCalls(stream, msg, calls);
			return;
		}
		if (truncated) {
			throw Error(`truncated_pi_tool: ${text.slice(0, 120)}`);
		}
		if ((invalid > 0 && !prose) || text.trimStart().startsWith(marker)) {
			throw Error(`invalid_pi_tool: ${text.slice(0, 120)}`);
		}
		const rawRest = pending ? pending.slice(sent) : text;
		const rest = sent === 0 ? stripProtocolStutter(rawRest) : rawRest;
		if (rest) append("text", rest);
		active?.end();
	};
	return {
		pushThought(delta: string) {
			append("thinking", delta);
		},
		pushText,
		finishAcp() {
			finalizeText("");
		},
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

function buildAcpPrompt(
	messages: readonly Message[],
	resumed: boolean,
	supportsImage: boolean,
	state: AcpSessionState,
) {
	const instructions = getCurrentSystemPrompt(messages);
	const tools = getCurrentTools(messages);
	const instructionsHash = sha256(instructions ?? "");
	const toolsHash = sha256(JSON.stringify(tools));
	const start = resumed ? messages.findLastIndex((m) => m.role === "assistant") + 1 : 0;
	const images: AcpPromptPart[] = [];
	const slice = messages
		.slice(start)
		.filter((m) => m.role !== "system")
		.map((m) => {
			if (!supportsImage || m.role !== "user" || !Array.isArray(m.content)) return m;
			const content = m.content.map((part) => {
				if (part.type !== "image") return part;
				const index = images.length;
				images.push({ type: "image", data: part.data, mimeType: part.mimeType });
				return { type: "image_ref", index, mimeType: part.mimeType };
			});
			return { ...m, content };
		});
	const includeInstructions = !resumed || instructionsHash !== state.lastInstructionsHash;
	const includeTools = !resumed || toolsHash !== state.lastToolsHash;
	const text = JSON.stringify({
		...(includeInstructions ? { instructions } : {}),
		...(includeTools ? { tools } : {}),
		messages: slice,
	});
	return { parts: [{ type: "text" as const, text }, ...images], instructionsHash, toolsHash };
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
	const shouldRotate = (s: AcpSessionState) =>
		s.lastTotalTokens >= ACP_ROTATE_CONTEXT_TOKENS || messages.length < s.lastMessageCount;
	const { session, resumed } = await pool.acquire(
		key,
		expectedSessionId,
		model.id,
		options?.reasoning,
		shouldRotate,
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
		await session.prompt(
			parts,
			{
				onThought: (delta) => output.pushThought(delta),
				onText: (delta) => output.pushText(delta),
				onUsage: (usage) => applyAcpUsage(msg, usage),
			},
			options?.signal,
		);
		output.finishAcp();
		Object.assign(session.state, {
			lastInstructionsHash: instructionsHash,
			lastToolsHash: toolsHash,
			lastMessageCount: messages.length,
			lastTotalTokens: msg.usage.input + msg.usage.cacheRead,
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
	const child = spawn(bin, args, { cwd, env, signal: options?.signal, stdio: "pipe" });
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

function createInitialMessage(model: Request[0]): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		model: model.id,
		provider: model.provider,
		content: [],
		timestamp: Date.now(),
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

export function agyStream(bin: string, env: NodeJS.ProcessEnv, config?: AgyStreamOptions): Stream {
	const sessions = new Map<string, string>();
	const pool = config?.acp ? createAcpPool(bin, env, { idleTimeoutMs: config.idleTimeoutMs }) : undefined;
	return (...request) => {
		const [model, { messages }, options] = request;
		const stream = createAssistantMessageEventStream();
		const msg = createInitialMessage(model);
		stream.push({ type: "start", partial: msg });
		const key = options?.sessionId && JSON.stringify([options.sessionId, model.id]);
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
			const reason = options?.signal?.aborted ? "aborted" : "error";
			msg.stopReason = reason;
			msg.errorMessage = reason === "aborted" ? "已取消" : diagnostic(String(error));
			stream.push({ type: "error", reason, error: msg });
		});
		return stream;
	};
}
