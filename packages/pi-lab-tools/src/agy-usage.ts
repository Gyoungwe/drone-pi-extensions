import { createHash } from "node:crypto";
import {
	type AssistantMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Message,
} from "@earendil-works/pi-ai";
export type AcpPromptPart =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };
export interface AcpUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}
export interface AcpTurnCallbacks {
	onThought: (delta: string) => void;
	onText: (delta: string) => void;
	onUsage: (usage: AcpUsage) => void;
}
export interface AcpSessionState {
	lastInstructionsHash: string | undefined;
	lastToolsHash: string | undefined;
	lastMessageCount: number;
	lastTotalTokens: number;
	lastToolCount: number;
	lastUsageBasis?: string;
	lastRotationReason?: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export const ACP_ROTATE_CONTEXT_TOKENS = 320_000;
const TOOL_SHIFT_MIN_BASELINE = 8;
const TOOL_SHIFT_DELTA = 8;

export type AgyErrorStage = "handshake" | "prompt" | "parse" | "transport" | "stream";

export type AgyErrorKind =
	| "auth"
	| "quota"
	| "cancel"
	| "timeout"
	| "protocol"
	| "truncated"
	| "rpc"
	| "unknown";

export interface AgyErrorInfo {
	stage: AgyErrorStage;
	kind: AgyErrorKind;
	rpcCode?: number;
	retryable: boolean;
	stopReason?: string;
}

export class AgyDiagnosticError extends Error {
	readonly stage: AgyErrorStage;
	readonly kind: AgyErrorKind;
	readonly rpcCode?: number;
	readonly retryable: boolean;
	readonly stopReason?: string;

	constructor(message: string, info: AgyErrorInfo) {
		super(message);
		this.name = "AgyDiagnosticError";
		this.stage = info.stage;
		this.kind = info.kind;
		this.rpcCode = info.rpcCode;
		this.retryable = info.retryable;
		this.stopReason = info.stopReason;
	}
}

export type ActiveContextBasis = "input_only" | "input_inclusive" | "max_input_cache";

export interface ActiveContextSnapshot {
	tokens: number;
	basis: ActiveContextBasis;
}

export interface UsageLike {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite?: number;
	reasoning?: number;
	totalTokens: number;
}

/**
 * Estimates the active context window snapshot without unconditionally summing input + cacheRead.
 * When upstream totalTokens matches input + output (+ optional cacheWrite / reasoning) without cacheRead,
 * cacheRead is cumulative/inclusive and input alone reflects the active turn context.
 */
export function estimateActiveContextTokens(usage: UsageLike): ActiveContextSnapshot {
	const input = Math.max(0, Number.isFinite(usage.input) ? usage.input : 0);
	const output = Math.max(0, Number.isFinite(usage.output) ? usage.output : 0);
	const cacheRead = Math.max(0, Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0);
	const cacheWrite = Math.max(0, Number.isFinite(usage.cacheWrite ?? 0) ? (usage.cacheWrite ?? 0) : 0);
	const reasoning = Math.max(0, Number.isFinite(usage.reasoning ?? 0) ? (usage.reasoning ?? 0) : 0);
	const total = Math.max(0, Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0);
	if (cacheRead === 0) return { tokens: input, basis: "input_only" };
	const base = input + output;
	if (
		total > 0 &&
		input > 0 &&
		(total === base ||
			total === base + cacheWrite ||
			(reasoning > 0 && (total === base + reasoning || total === base + cacheWrite + reasoning)))
	) {
		return { tokens: input, basis: "input_inclusive" };
	}
	return { tokens: Math.max(input, cacheRead), basis: "max_input_cache" };
}

export type AcpRotationReason = "context_tokens" | "compaction" | "tools_changed";

export function evaluateAcpRotation(
	state: AcpSessionState,
	currentMessageCount: number,
	currentToolCount: number,
): { rotate: boolean; reason?: AcpRotationReason } {
	if (state.lastTotalTokens >= ACP_ROTATE_CONTEXT_TOKENS) {
		return { rotate: true, reason: "context_tokens" };
	}
	if (currentMessageCount < state.lastMessageCount) {
		return { rotate: true, reason: "compaction" };
	}
	if (
		state.lastToolCount >= TOOL_SHIFT_MIN_BASELINE &&
		Math.abs(currentToolCount - state.lastToolCount) >= TOOL_SHIFT_DELTA
	) {
		return { rotate: true, reason: "tools_changed" };
	}
	return { rotate: false };
}

export function classifyAgyErrorKind(message: string, rpcCode?: number): AgyErrorKind {
	if (rpcCode === -32800 || /\b(?:aborted|cancelled|canceled)\b/iu.test(message)) return "cancel";
	if (/truncated_pi_tool|max_tokens/iu.test(message)) return "truncated";
	if (/invalid_pi_tool|malformed|undeclared tool/iu.test(message)) return "protocol";
	if (/timeout|timed?\s*out|deadline/iu.test(message)) return "timeout";
	if (/quota|credits balance|429|resource.exhausted|rate.limit|usage limit/iu.test(message)) return "quota";
	if (/login|log in|auth|sign.in|credential|401|onboard/iu.test(message)) return "auth";
	if (typeof rpcCode === "number") return "rpc";
	return "unknown";
}

export function isRetryableKind(kind: AgyErrorKind): boolean {
	return kind === "timeout" || kind === "protocol" || kind === "truncated" || kind === "rpc";
}

export function formatAgyDiagnostic(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const info: Partial<AgyErrorInfo> =
		error instanceof AgyDiagnosticError
			? error
			: { kind: classifyAgyErrorKind(raw), retryable: isRetryableKind(classifyAgyErrorKind(raw)) };
	if (/truncated_pi_tool/iu.test(raw) || info.kind === "truncated")
		return "Antigravity 单次工具调用内容过长被截断，请发「继续」让助手分段写入。";
	if (/invalid_pi_tool/iu.test(raw) || info.kind === "protocol")
		return "Antigravity 返回的工具调用格式异常，请点重试或发「继续」恢复。";
	if (/empty result/iu.test(raw)) return "Antigravity 本轮未返回内容，请点重试或发「继续」恢复。";
	if (info.kind === "cancel") return "已取消";
	if (info.kind === "quota") return "Antigravity 额度不足或已达上限，请用 agy usage 查看恢复时间。";
	if (info.kind === "auth")
		return "Antigravity 尚未登录或授权已过期，请运行 agy login 或在提供商设置中重新登录。";
	if (info.kind === "timeout") {
		const stage = info.stage ? ` [${info.stage}]` : "";
		return `Antigravity CLI 请求超时${stage}，请点重试或发「继续」恢复。`;
	}
	if (info.kind === "rpc" || info.stage) {
		const parts = [
			info.stage ? `stage=${info.stage}` : undefined,
			info.kind ? `kind=${info.kind}` : undefined,
			typeof info.rpcCode === "number" ? `code=${info.rpcCode}` : undefined,
			typeof info.retryable === "boolean" ? `retryable=${info.retryable}` : undefined,
		].filter((p): p is string => Boolean(p));
		const suffix = parts.length > 0 ? `（${parts.join(", ")}）` : "";
		return `Antigravity CLI 请求失败${suffix}，请检查 agy 版本、网络与登录状态。`;
	}
	return "Antigravity CLI 请求失败，请检查 agy 版本、网络与登录状态。";
}

export function buildAcpPrompt(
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

export function createInitialMessage(model: {
	api: AssistantMessage["api"];
	id: string;
	provider: AssistantMessage["provider"];
}): AssistantMessage {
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
