import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createPiSpecialistRunner } from "../src/core/specialist-pi-model.js";

const model = { provider: "faux", id: "faux-1" } as Model<Api>;
const pinned = { provider: "other", id: "other-1" } as Model<Api>;

function assistant(args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		api: "faux",
		provider: "faux",
		model: "faux-1",
		stopReason: "toolUse",
		timestamp: 0,
		content: [{ type: "toolCall", id: "call-1", name: "knowledge_submit", arguments: args }],
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	} as AssistantMessage;
}

function context(current: Model<Api> | undefined) {
	const calls: { model: Model<Api>; context: Context; maxTokens?: number }[] = [];
	return {
		calls,
		ctx: {
			model: current,
			thinkingLevel: "low",
			modelRegistry: {
				find: (provider: string, id: string) =>
					[model, pinned].find((item) => item.provider === provider && item.id === id),
				async complete(target: Model<Api>, input: Context, options?: { maxTokens?: number }) {
					calls.push({ model: target, context: input, maxTokens: options?.maxTokens });
					return assistant({ summary: "found", source_paths: ["Library/a.md"], cautions: [] });
				},
			},
		},
	};
}

const request = {
	role: "navigator" as const,
	task: "find it",
	packet: "{}",
	capabilities: [],
	check: async () => undefined,
	progress: () => undefined,
};

describe("Pi specialist runner", () => {
	it("calls the session's active model through ctx.modelRegistry and records usage", async () => {
		const { ctx, calls } = context(model);
		const result = await createPiSpecialistRunner(ctx)(request);
		expect(result).toMatchObject({
			data: { summary: "found", source_paths: ["Library/a.md"] },
			model: "faux/faux-1",
			thinkingLevel: "low",
			usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: 0.01, reported: true },
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].model).toBe(model);
		expect(calls[0].context.tools?.map((tool) => tool.name)).toEqual(["knowledge_submit"]);
		expect(calls[0].context.systemPrompt).toContain("isolated knowledge-service worker");
	});

	it("uses pi-knowledge.specialistModel when pinned and refuses without any model", async () => {
		const { ctx, calls } = context(model);
		await createPiSpecialistRunner(ctx, () => "other/other-1")(request);
		expect(calls[0].model).toBe(pinned);
		await expect(createPiSpecialistRunner(context(undefined).ctx)(request)).rejects.toThrow(
			"No active Pi model",
		);
		await expect(createPiSpecialistRunner(ctx, () => "missing/x")(request)).rejects.toThrow("not available");
	});
});
