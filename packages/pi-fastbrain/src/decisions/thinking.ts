const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
export interface ThinkingModelLike {
	id?: string;
	api?: string;
	provider?: string;
	baseUrl?: string;
	reasoning?: boolean;
	compat?: { thinkingFormat?: string; supportsReasoningEffort?: boolean } | Record<string, unknown>;
	thinkingLevelMap?: { off?: string | null } | Record<string, unknown>;
}

export interface DisableThinkingStreamOptions {
	reasoning: undefined;
	onPayload: (payload: unknown, model?: unknown) => unknown;
}

const LOCAL_OPENAI_PROVIDER_RE = /^(?:strata|ollama|local|lmstudio|vllm|llamacpp)$/i;
const PRIVATE_HOST_RE =
	/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[^/:]+\.local|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/|$)/i;

function isOfficialOpenAIEndpoint(model: ThinkingModelLike | undefined): boolean {
	if (!model) return false;
	if (model.provider === "openai") return true;
	return typeof model.baseUrl === "string" && model.baseUrl.toLowerCase().includes("api.openai.com");
}

function isLocalOpenAIEndpoint(model: ThinkingModelLike): boolean {
	const provider = typeof model.provider === "string" ? model.provider : "";
	const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl : "";
	return LOCAL_OPENAI_PROVIDER_RE.test(provider) || PRIVATE_HOST_RE.test(baseUrl);
}

function hasExplicitThinkingControl(payload: Record<string, unknown>): boolean {
	if (
		"enable_thinking" in payload ||
		"thinking" in payload ||
		"reasoning" in payload ||
		"reasoning_effort" in payload
	) {
		return true;
	}
	return isRecord(payload.chat_template_kwargs) && "enable_thinking" in payload.chat_template_kwargs;
}

/**
 * Ensure short-budget OpenAI-compatible requests (Strata / llama.cpp / vLLM / Qwen) explicitly
 * turn off thinking when configured via `compat.thinkingFormat` or targeting a local/private server,
 * while leaving strict cloud OpenAI-compatible endpoints (OpenAI, Groq, DeepSeek, xAI, etc.) untouched
 * so unknown fields never trigger HTTP 400.
 */
export function disableThinkingOnPayload(payload: unknown, model?: unknown): unknown {
	if (!isRecord(payload)) return undefined;
	const target = isRecord(model) ? (model as ThinkingModelLike) : undefined;
	if (target?.api !== "openai-completions" || isOfficialOpenAIEndpoint(target)) return undefined;
	if (hasExplicitThinkingControl(payload)) return undefined;
	const compat = isRecord(target.compat) ? target.compat : undefined;
	const format = compat?.thinkingFormat;
	if (format === "qwen") {
		return { ...payload, enable_thinking: false };
	}
	if (format === "qwen-chat-template") {
		const existing = isRecord(payload.chat_template_kwargs) ? payload.chat_template_kwargs : {};
		return { ...payload, chat_template_kwargs: { ...existing, enable_thinking: false } };
	}
	if (format === "deepseek" || format === "zai") {
		return { ...payload, thinking: { type: "disabled" } };
	}
	if (format === "together") {
		return { ...payload, reasoning: { enabled: false } };
	}
	if (format === "openrouter") {
		return { ...payload, reasoning: { effort: "none" } };
	}
	if (format === "openai") {
		if (compat?.supportsReasoningEffort === false) return undefined;
		const levelMap = isRecord(target.thinkingLevelMap) ? target.thinkingLevelMap : undefined;
		if (levelMap && typeof levelMap.off !== "string") return undefined;
		return { ...payload, reasoning_effort: typeof levelMap?.off === "string" ? levelMap.off : "none" };
	}
	if (format !== undefined || !isLocalOpenAIEndpoint(target)) return undefined;
	const existing = isRecord(payload.chat_template_kwargs) ? payload.chat_template_kwargs : {};
	return {
		...payload,
		enable_thinking: false,
		chat_template_kwargs: { ...existing, enable_thinking: false },
	};
}

/**
 * Build Pi SDK `completeSimple` options that explicitly disable thinking/CoT for short-budget calls
 * (session summaries, connectivity probes): `reasoning: undefined` disables thinking across Anthropic,
 * Google, Bedrock, OpenAI Codex, and configured OpenAI-compatible adapters, while `onPayload` guarantees
 * local OpenAI-compatible servers (Strata/llama.cpp/vLLM) receive an explicit thinking-off parameter.
 */
export function disableThinkingOptions(model?: ThinkingModelLike): DisableThinkingStreamOptions {
	return {
		reasoning: undefined,
		onPayload: (payload, target) => disableThinkingOnPayload(payload, target ?? model),
	};
}
