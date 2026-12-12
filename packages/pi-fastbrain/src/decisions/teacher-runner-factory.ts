import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { disableThinkingOptions, type ThinkingModelLike } from "./thinking.js";
export type OneShotRuntimeModel = Parameters<ModelRuntime["completeSimple"]>[0];

export interface OneShotTextRequest {
	readonly model: OneShotRuntimeModel;
	readonly prompt: string;
	readonly maxTokens: number;
	readonly timeoutMs: number;
	readonly systemPrompt?: string;
}

export interface OneShotTextResult {
	readonly model: string;
	readonly text: string;
}

import { TEACHER_MAX_TOKENS, type TeacherModelRunner } from "./teacher-judge.js";

const DEFAULT_TEACHER_TIMEOUT_MS = 10_000;

export interface TeacherRunnerFactoryDeps {
	/** Returns the active session's main model if a session is currently open. */
	readonly getActiveModel: () => OneShotRuntimeModel | undefined;
	/** Lazily retrieves Pi's ModelRuntime to resolve default model and run one-shot completion. */
	readonly getModelRuntime: () => Promise<Pick<ModelRuntime, "getModel" | "completeSimple">>;
	/** Optional override for resolving the default model when no session is active. */
	readonly resolveDefaultModel?: (runtime: Pick<ModelRuntime, "getModel">) => OneShotRuntimeModel | undefined;
	/** Optional override for one-shot completion (test seam). */
	readonly runOneShot?: (
		runtime: Pick<ModelRuntime, "completeSimple">,
		req: OneShotTextRequest,
	) => Promise<OneShotTextResult | undefined>;
	readonly timeoutMs?: number;
}

const TEACHER_SYSTEM_PROMPT =
	"You are a concise structured decision judge. Output ONLY valid compact JSON matching the requested schema.";

/**
 * Executes a bounded one-shot completion with thinking explicitly disabled so short `<=128` token
 * teacher calls never burn their entire output budget inside `<think>` blocks.
 */
async function runTeacherOneShot(
	runtime: Pick<ModelRuntime, "completeSimple">,
	req: OneShotTextRequest,
): Promise<OneShotTextResult | undefined> {
	if (!req.model?.provider || !req.model?.id) return undefined;
	const timeoutMs = Number.isFinite(req.timeoutMs) ? Math.max(1, Math.floor(req.timeoutMs)) : 10_000;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(undefined);
		}, timeoutMs);
	});
	const completion = Promise.resolve()
		.then(() =>
			runtime.completeSimple(
				req.model,
				{
					...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
					messages: [{ role: "user", content: req.prompt, timestamp: Date.now() }],
				},
				{
					maxTokens: req.maxTokens,
					maxRetries: 0,
					signal: controller.signal,
					timeoutMs,
					...disableThinkingOptions(req.model as ThinkingModelLike),
				},
			),
		)
		.catch(() => undefined);
	try {
		const response = await Promise.race([completion, deadline]);
		if (!response || controller.signal.aborted) return undefined;
		if (response.stopReason === "error" || response.stopReason === "aborted") return undefined;
		if (!Array.isArray(response.content)) return undefined;
		const text = response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
		if (!text) return undefined;
		return { model: `${req.model.provider}/${req.model.id}`, text };
	} catch {
		return undefined;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Builds an async, non-blocking production TeacherModelRunner that reuses the active or default
 * configured main model, enforces `maxTokens <= 128` and an independent timeout, explicitly
 * disables thinking/reasoning, preserves the exact `provider/model-id` for fail-closed
 * `classifyLicenseTier`, and silently returns `undefined` on any unavailability or error.
 */
export function createTeacherRunner(deps: TeacherRunnerFactoryDeps): TeacherModelRunner {
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TEACHER_TIMEOUT_MS;
	const resolveDefault = deps.resolveDefaultModel ?? (() => undefined);
	const execute = deps.runOneShot ?? runTeacherOneShot;

	return async ({ prompt, maxTokens }) => {
		try {
			const runtime = await deps.getModelRuntime();
			const model = deps.getActiveModel() ?? resolveDefault(runtime);
			if (!model) return undefined;
			const cappedMaxTokens = Number.isFinite(maxTokens)
				? Math.max(1, Math.min(TEACHER_MAX_TOKENS, Math.floor(maxTokens)))
				: TEACHER_MAX_TOKENS;
			const result = await execute(runtime, {
				model,
				prompt,
				maxTokens: cappedMaxTokens,
				timeoutMs,
				systemPrompt: TEACHER_SYSTEM_PROMPT,
			});
			if (!result?.text.trim()) return undefined;
			return { model: result.model, text: result.text };
		} catch {
			return undefined;
		}
	};
}
