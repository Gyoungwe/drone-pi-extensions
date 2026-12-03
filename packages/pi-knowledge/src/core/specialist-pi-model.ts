import type { Api, AssistantMessage, Context, Model, Usage } from "@earendil-works/pi-ai";
import type { KnowledgeSpecialistRun } from "./specialist-host.js";
import { type ModelToolStepUsage, runKnowledgeSpecialist } from "./specialist-model-loop.js";

/** The slice of a Pi extension context a specialist reads; getters stay live across model switches. */
export interface PiModelContext {
	readonly model: Model<Api> | undefined;
	readonly thinkingLevel?: string;
	readonly modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		complete(
			model: Model<Api>,
			context: Context,
			options?: { signal?: AbortSignal; maxTokens?: number },
		): Promise<AssistantMessage>;
	};
}

function stepUsage(usage: Usage | undefined): ModelToolStepUsage {
	if (!usage)
		return {
			inputTokens: null,
			outputTokens: null,
			cacheReadTokens: null,
			cacheWriteTokens: null,
			reasoningTokens: null,
			totalTokens: null,
			cost: null,
			reportedFields: [],
		};
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		reasoningTokens: usage.reasoning ?? null,
		totalTokens: usage.totalTokens,
		cost: usage.cost.total,
		reportedFields: [
			"inputTokens",
			"outputTokens",
			"cacheReadTokens",
			"cacheWriteTokens",
			"totalTokens",
			"cost",
		],
	};
}

/**
 * Specialists run on the session's active Pi model through `ctx.modelRegistry`, so configured
 * and extension-registered providers both work. `pi-knowledge.specialistModel` ("provider/id")
 * pins another model.
 */
export function createPiSpecialistRunner(
	ctx: PiModelContext,
	pinned: () => string | null = () => null,
): KnowledgeSpecialistRun {
	const resolveModel = (): Model<Api> => {
		const reference = pinned();
		if (reference) {
			const [provider, ...rest] = reference.split("/");
			const model = ctx.modelRegistry.find(provider, rest.join("/"));
			if (!model) throw new Error(`pi-knowledge.specialistModel ${reference} is not available`);
			return model;
		}
		if (!ctx.model) throw new Error("No active Pi model for the knowledge specialist; select a model first");
		return ctx.model;
	};
	return (request) =>
		runKnowledgeSpecialist(
			{
				select: async () => {
					const model = resolveModel();
					return { provider: model.provider, model: model.id, thinkingLevel: ctx.thinkingLevel ?? "off" };
				},
				step: async (input, signal) => {
					const model =
						ctx.modelRegistry.find(input.selection.provider, input.selection.model) ?? resolveModel();
					const reply = await ctx.modelRegistry.complete(
						model,
						{ systemPrompt: input.systemPrompt, messages: [...input.messages], tools: [...input.tools] },
						{ signal, maxTokens: input.maxTokens },
					);
					return { selection: input.selection, reply, usage: stepUsage(reply.usage) };
				},
			},
			request,
		);
}
