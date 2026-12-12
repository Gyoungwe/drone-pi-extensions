import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

type Stream = NonNullable<ProviderConfig["streamSimple"]>;
type Request = Parameters<Stream>;
const marker = "<pi_tool>";
// The CLI only generates text. Never give it the project or native executors.
const agent = `---
name: pi-model
description: Pi inference only
mainAgent: true
subagent: false
inheritMcp: false
excludeDefaultComponents: true
tools: []
---
# Instructions
Answer the Pi transcript. Never execute actions. To request a tool return ONLY
<pi_tool>{"name":"tool_name","arguments":{}}</pi_tool>
using a declared tool. Wait for Pi's tool result before continuing.`;

export function diagnostic(message: string) {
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

function tool(stream: AssistantMessageEventStream, partial: AssistantMessage, text: string, tools: Tool[]) {
	const match = /^<pi_tool>([\s\S]*)<\/pi_tool>$/u.exec(text.trim());
	if (!match) throw Error("invalid tool");
	const data = JSON.parse(match[1] ?? "");
	if (
		!tools.some((t) => t.name === data.name) ||
		!data.arguments ||
		typeof data.arguments !== "object" ||
		Array.isArray(data.arguments)
	)
		throw Error("invalid tool");
	const contentIndex = partial.content.length;
	const toolCall = { type: "toolCall" as const, id: randomUUID(), name: data.name, arguments: {} };
	partial.content.push(toolCall);
	stream.push({ type: "toolcall_start", contentIndex, partial });
	toolCall.arguments = data.arguments;
	stream.push({ type: "toolcall_delta", delta: JSON.stringify(data.arguments), contentIndex, partial });
	stream.push({ type: "toolcall_end", toolCall, contentIndex, partial });
	partial.stopReason = "toolUse";
}

interface Frame {
	event: string;
	conversation_id?: string;
	text_delta?: string | { text?: string; delta?: string };
	thinking_delta?: string;
	step_update?: { thinking?: string; step_type?: string };
	result?: {
		status: string;
		response?: string;
		error?: string;
		conversation_id?: string;
		usage?: Record<string, number>;
	};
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
	return {
		accept(frame: Frame) {
			if (frame.conversation_id) msg.responseId = frame.conversation_id;
			if (frame.result) result = frame.result;
			const thought = frame.thinking_delta ?? frame.step_update?.thinking;
			if (typeof thought === "string") append("thinking", thought);
			const raw = frame.text_delta;
			const delta = typeof raw === "string" ? raw : (raw?.text ?? raw?.delta);
			if (typeof delta !== "string") return;
			pending += delta;
			const candidate = pending.trimStart();
			if (!marker.startsWith(candidate) && !candidate.startsWith(marker)) {
				append("text", pending.slice(sent));
				sent = pending.length;
			}
		},
		finish(stderr: string) {
			if (result?.status !== "SUCCESS") throw Error(result?.error || stderr);
			msg.responseId = result.conversation_id ?? msg.responseId;
			const usage = result.usage;
			if (usage)
				Object.assign(msg.usage, {
					input: usage.input_tokens ?? 0,
					output: usage.output_tokens ?? 0,
					cacheRead: usage.cache_read_tokens ?? 0,
					totalTokens: usage.total_tokens ?? 0,
					reasoning: usage.thinking_tokens ?? 0,
				});
			const text = pending || result.response || "";
			if (!text.trim()) throw Error("empty result");
			if (text.trimStart().startsWith(marker)) {
				active?.end();
				tool(stream, msg, text, tools);
			} else {
				if (!pending || marker.startsWith(text.trimStart())) append("text", text);
				active?.end();
			}
		},
	};
}

async function run(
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
	const dir = join(cwd, ".agents", "agents", "pi-model");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "agent.md"), agent, { mode: 0o600 });
	const args = [
		"--agent",
		"pi-model",
		"--settings",
		JSON.stringify({ trustedWorkspaces: [cwd] }),
		"--disable-slash-commands",
		"--mode",
		"auto",
		"--dangerously-skip-permissions",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
	];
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

export function agyStream(bin: string, env: NodeJS.ProcessEnv): Stream {
	const sessions = new Map<string, string>();
	return (...request) => {
		const [model, { messages }, options] = request;
		const stream = createAssistantMessageEventStream();
		const msg: AssistantMessage = {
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
		stream.push({ type: "start", partial: msg });
		const key = options?.sessionId && JSON.stringify([options.sessionId, model.id]);
		const previous = messages.findLast((m) => m.role === "assistant");
		const resume = key && previous?.responseId === sessions.get(key) ? previous?.responseId : undefined;
		if (key) sessions.delete(key);
		void (async () => {
			const cwd = await mkdtemp(join(tmpdir(), "pi-agy-"));
			try {
				await run(bin, env, cwd, request, resume, decoder(stream, msg, getCurrentTools(messages)));
			} finally {
				await rm(cwd, { recursive: true, force: true });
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
