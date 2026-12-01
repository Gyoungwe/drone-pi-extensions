import type { PluginRuntimeContext, PluginRuntimeOperation } from "@gyoungwe/plugin-api/runtime";
import { TIDY_BATCH_LIMIT } from "../core/kb-tidy-apply.js";
import { TIDY_CATEGORIES, type TidyCategory } from "../core/kb-tidy-catalog.js";
import type { KnowledgeTidy } from "./tidy-service.js";

const revision = { type: "integer", minimum: 1 };
const planId = { type: "string", pattern: "^[0-9a-f]{64}$" };
const category = { enum: [...TIDY_CATEGORIES] };
const path = { type: "string", minLength: 1, maxLength: 4096 };
const open = { type: "object" };
const list = { type: "array", items: open };
const input = (properties: Record<string, object>, required: string[]) => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

/**
 * The tidy runtime API (`knowledge-tidy/1`). tidyPlan stages a plan in plugin-private state;
 * tidyApply, tidyMoves and tidyUndo change the Vault and are called by the knowledge panel or the
 * host only after the user confirmed that exact plan, batch or file. No model tool reaches them.
 */
export function createTidyOperations(tidy: KnowledgeTidy, callerProject: CallerProject) {
	return { ...planOperations(tidy, callerProject), ...applyOperations(tidy, callerProject) };
}

type CallerProject = (call: PluginRuntimeContext) => Promise<string | null>;

function planOperations(
	tidy: KnowledgeTidy,
	callerProject: CallerProject,
): Record<string, PluginRuntimeOperation> {
	return {
		tidyPlan: {
			inputSchema: input({ revision, categories: { type: "array", items: category, minItems: 1 } }, [
				"revision",
			]),
			resultSchema: open,
			effect: "write",
			execute: async (value, call) =>
				tidy.plan(
					value as { revision: number; categories?: TidyCategory[] },
					await callerProject(call),
					true,
				),
		},
		tidyPlans: {
			inputSchema: input({ revision }, ["revision"]),
			resultSchema: list,
			effect: "read",
			execute: async (value, call) =>
				tidy.plans((value as { revision: number }).revision, await callerProject(call)),
		},
		tidyFiles: {
			inputSchema: input(
				{
					revision,
					planId,
					category,
					offset: { type: "integer", minimum: 0 },
					limit: { type: "integer", minimum: 1, maximum: 50 },
				},
				["revision", "planId"],
			),
			resultSchema: open,
			effect: "read",
			execute: async (value, call) =>
				tidy.files(value as Parameters<KnowledgeTidy["files"]>[0], await callerProject(call)),
		},
	};
}

/** Apply, move and undo change the Vault, each after one explicit user confirmation; history reads. */
function applyOperations(
	tidy: KnowledgeTidy,
	callerProject: CallerProject,
): Record<string, PluginRuntimeOperation> {
	return {
		tidyApply: {
			inputSchema: input(
				{
					revision,
					planId,
					exclude: { type: "array", items: path, maxItems: 10000 },
					includeRecent: { type: "boolean" },
					limit: { type: "integer", minimum: 1, maximum: TIDY_BATCH_LIMIT },
				},
				["revision", "planId"],
			),
			resultSchema: open,
			effect: "write",
			execute: async (value, call) =>
				tidy.apply(value as Parameters<KnowledgeTidy["apply"]>[0], await callerProject(call)),
		},
		tidyMoves: {
			inputSchema: input({ revision, planId }, ["revision", "planId"]),
			resultSchema: open,
			effect: "write",
			execute: async (value, call) =>
				tidy.moves(value as Parameters<KnowledgeTidy["moves"]>[0], await callerProject(call)),
		},
		tidyHistory: {
			inputSchema: input({ revision }, ["revision"]),
			resultSchema: list,
			effect: "read",
			execute: async (value, call) =>
				tidy.history((value as { revision: number }).revision, await callerProject(call)),
		},
		tidyUndo: {
			inputSchema: input({ revision, batchId: { type: "string", pattern: "^[0-9a-f-]{36}$" }, path }, [
				"revision",
				"batchId",
			]),
			resultSchema: open,
			effect: "write",
			execute: async (value, call) =>
				tidy.undo(value as Parameters<KnowledgeTidy["undo"]>[0], await callerProject(call)),
		},
	};
}
