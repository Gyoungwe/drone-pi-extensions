import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { formatTodoList, readWorkbench, type TodoItem, WORKBENCH_ENTRY } from "../workbench.js";
import { toolMeta } from "./shared.js";

export const TODO_TOOL_NAME = "todo";
/** Items per call (the whole list is replaced each time). */
const MAX_TODOS = 50;

/** Drop empty items, keep at most one `in_progress` (the first), cap the length. */
export function normalizeTodos(raw: readonly TodoItem[]): TodoItem[] {
	const out: TodoItem[] = [];
	let inProgressSeen = false;
	for (const item of raw) {
		const content = item.content.trim();
		if (!content || out.length >= MAX_TODOS) continue;
		const status = item.status === "in_progress" && inProgressSeen ? "pending" : item.status;
		if (status === "in_progress") inProgressSeen = true;
		out.push({ content, status });
	}
	return out;
}

const todoParams = Type.Object({
	todos: Type.Array(
		Type.Object({
			content: Type.String({ minLength: 1, description: "Task description" }),
			status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
		}),
		{ maxItems: MAX_TODOS, description: "The FULL updated task list (replaces the previous list)" },
	),
});

/**
 * The task list of complex multi-step work, kept as the session Workbench's tasks (it replaced
 * 0.x `workbench_plan`/`workbench_todo`). Full-replace protocol: the latest list is in the result.
 */
export function makeTodoTool(pi: Pick<ExtensionAPI, "appendEntry">): ToolDefinition<typeof todoParams> {
	return {
		name: TODO_TOOL_NAME,
		label: "Todo",
		description:
			"Create and update the live task/todo list shown in the sidebar whenever the user asks to plan tasks or during multi-step work. Call directly with the FULL updated list on every change (pending / in_progress / completed) — no extra approval popup is needed. Keep at most ONE item in_progress, mark items completed as soon as they are done, and pass an empty list when the whole task is finished.",
		promptSnippet: "todo({todos})",
		parameters: todoParams,
		...toolMeta(false),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const todos = normalizeTodos(params.todos);
			const current = readWorkbench(ctx.sessionManager.getBranch());
			pi.appendEntry(WORKBENCH_ENTRY, { ...current, todos, updatedAt: new Date().toISOString() });
			const text = todos.length
				? `Current task list:\n${formatTodoList(todos)}`
				: "Todo list cleared (empty).";
			return { content: [{ type: "text", text }], details: { v: 1 as const, todos } };
		},
	};
}
