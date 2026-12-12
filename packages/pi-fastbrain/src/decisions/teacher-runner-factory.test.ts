import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { sanitizeLocalConnectionResult } from "./target.js";
import { classifyLicenseTier } from "./teacher-judge.js";
import { createTeacherRunner } from "./teacher-runner-factory.js";

type RuntimeModel = Parameters<ModelRuntime["completeSimple"]>[0];

function makeFakeRuntime(replyText = '{"expected":{"needVault":false},"rationale":"ok"}') {
	const completeSimple = vi.fn(async () => ({
		stopReason: "stop",
		content: [{ type: "text", text: replyText }],
	}));
	const runtime = {
		getModel: vi.fn(),
		completeSimple: completeSimple as unknown as ModelRuntime["completeSimple"],
	};
	return { runtime, completeSimple };
}

describe("P0-6: teacher runner disables thinking for short judgment calls", () => {
	it("passes reasoning: undefined and local OpenAI no-thinking params for Strata/Qwen models", async () => {
		const { runtime, completeSimple } = makeFakeRuntime();
		const model = {
			provider: "strata",
			id: "qwen4-35b-a3b-ud-iq3_xxs",
			api: "openai-completions",
			baseUrl: "http://10.126.126.5:8080/v1",
		} as unknown as RuntimeModel;

		const runner = createTeacherRunner({
			getActiveModel: () => model,
			getModelRuntime: async () => runtime,
			timeoutMs: 2_000,
		});
		const result = await runner({ prompt: "Judge this turn", maxTokens: 128 });
		expect(result).toEqual({
			model: "strata/qwen4-35b-a3b-ud-iq3_xxs",
			text: '{"expected":{"needVault":false},"rationale":"ok"}',
		});
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const opts = (completeSimple.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
		expect(Object.hasOwn(opts, "reasoning")).toBe(true);
		expect(opts.reasoning).toBeUndefined();
		expect(opts.maxTokens).toBe(128);
		expect(opts.maxRetries).toBe(0);
		expect(opts.samplingParams).toBeUndefined();
		const onPayload = opts.onPayload as (payload: unknown, model?: unknown) => unknown;
		expect(typeof onPayload).toBe("function");
		expect(onPayload({ model: "qwen4-35b-a3b-ud-iq3_xxs", messages: [] }, model)).toEqual({
			model: "qwen4-35b-a3b-ud-iq3_xxs",
			messages: [],
			enable_thinking: false,
			chat_template_kwargs: { enable_thinking: false },
		});
	});

	it("passes reasoning: undefined without OpenAI samplingParams for strict cloud OpenAI models", async () => {
		const { runtime, completeSimple } = makeFakeRuntime();
		const model = {
			provider: "openai",
			id: "gpt-5",
			api: "openai-completions",
			baseUrl: "https://api.openai.com/v1",
		} as unknown as RuntimeModel;

		const runner = createTeacherRunner({
			getActiveModel: () => model,
			getModelRuntime: async () => runtime,
			timeoutMs: 2_000,
		});
		await runner({ prompt: "Judge this turn", maxTokens: 256 });
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const opts = (completeSimple.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
		expect(Object.hasOwn(opts, "reasoning")).toBe(true);
		expect(opts.reasoning).toBeUndefined();
		expect(opts.maxTokens).toBe(128);
		expect(opts.samplingParams).toBeUndefined();
	});
});

describe("P0-6: teacher runner cloud provider 400 safety", () => {
	it("does not inject unknown thinking fields on cloud DeepSeek / Groq / Anthropic models (prevents HTTP 400)", async () => {
		for (const cloudModel of [
			{
				provider: "deepseek",
				id: "deepseek-reasoner",
				api: "openai-completions",
				baseUrl: "https://api.deepseek.com",
			},
			{
				provider: "groq",
				id: "qwen-qwq-32b",
				api: "openai-completions",
				baseUrl: "https://api.groq.com/openai/v1",
			},
			{
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				api: "anthropic-messages",
			},
		]) {
			const { runtime, completeSimple } = makeFakeRuntime();
			const runner = createTeacherRunner({
				getActiveModel: () => cloudModel as unknown as RuntimeModel,
				getModelRuntime: async () => runtime,
				timeoutMs: 2_000,
			});
			await runner({ prompt: "Judge this turn", maxTokens: 128 });
			const opts = (completeSimple.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
			expect(Object.hasOwn(opts, "reasoning"), cloudModel.provider).toBe(true);
			expect(opts.reasoning, cloudModel.provider).toBeUndefined();
			expect(opts.samplingParams, cloudModel.provider).toBeUndefined();
			const onPayload = opts.onPayload as ((payload: unknown, model?: unknown) => unknown) | undefined;
			expect(
				onPayload?.({ model: cloudModel.id, messages: [] }, cloudModel),
				cloudModel.provider,
			).toBeUndefined();
		}
	});
});

describe("P1-9: local Laya connection probe model ID whitelist", () => {
	it("retains drone-laya-zh-en-v1 in availableModels and filters invalid IDs", () => {
		const sanitized = sanitizeLocalConnectionResult({
			ok: true,
			enabled: true,
			latencyMs: 84.6,
			model: "drone-laya-zh-en-v1",
			availableModels: ["drone-laya-zh-en-v1", "jev-latest", "bad model id!"],
			message: "internal hint",
		});
		expect(sanitized).toEqual({
			ok: true,
			enabled: true,
			latencyMs: 85,
			model: "drone-laya-zh-en-v1",
			availableModels: ["drone-laya-zh-en-v1", "jev-latest"],
		});
	});
});

describe("Strata open-weights corpus license tier whitelist", () => {
	it("classifies custom strata/* aliases as open-weights while staying fail-closed on closed models", () => {
		expect(classifyLicenseTier("strata/biosci")).toBe("open-weights");
		expect(classifyLicenseTier("strata/qwen4-35b-a3b-ud-iq3_xxs")).toBe("open-weights");
		expect(classifyLicenseTier("strata/claude-sonnet-4")).toBe("closed-api");
	});
});
