import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatTodoList, readWorkbench, TODO_REMINDER_CUSTOM_TYPE, type TodoItem } from "../workbench.js";
import { TODO_TOOL_NAME } from "./todo.js";

export { TODO_REMINDER_CUSTOM_TYPE } from "../workbench.js";

/** Extract a normalized todo list from a tool result `details` object; returns null if shape does not match. */
export function extractTodos(details: unknown): TodoItem[] | null {
	const record = details as { todos?: unknown } | null | undefined;
	if (!record || !Array.isArray(record.todos)) return null;
	const items: TodoItem[] = [];
	for (const raw of record.todos) {
		const item = raw as { content?: unknown; status?: unknown } | null | undefined;
		if (!item || typeof item.content !== "string" || item.content.length === 0) continue;
		if (item.status !== "pending" && item.status !== "in_progress" && item.status !== "completed") continue;
		items.push({ content: item.content, status: item.status });
	}
	return items;
}

/**
 * Re-inject the active `todo` list after compaction so the model does not lose track of multi-step work.
 * Uses `context` (not `before_agent_start`) because overflow compaction retries within the same run.
 */
export function registerTodoReminder(pi: Pick<ExtensionAPI, "on">): void {
	let currentTodos: TodoItem[] = [];
	let needsReminder = false;

	pi.on("session_start", (_event, ctx) => {
		currentTodos = readWorkbench(ctx.sessionManager.getBranch()).todos;
		needsReminder = false;
	});

	pi.on("session_tree", (_event, ctx) => {
		currentTodos = readWorkbench(ctx.sessionManager.getBranch()).todos;
		needsReminder = false;
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolName !== TODO_TOOL_NAME || event.isError) return;
		const todos = extractTodos((event.result as { details?: unknown } | undefined)?.details);
		if (todos) currentTodos = todos;
	});

	pi.on("session_compact", () => {
		needsReminder = true;
	});

	pi.on("context", (event) => {
		if (!needsReminder || currentTodos.length === 0) return;
		needsReminder = false;
		return {
			messages: [
				...event.messages,
				{
					role: "custom",
					customType: TODO_REMINDER_CUSTOM_TYPE,
					content: `The conversation history was compacted. Continue working on this task list:\n${formatTodoList(currentTodos)}`,
					display: false,
					details: { v: 1 as const, todos: currentTodos },
					timestamp: Date.now(),
				},
			],
		};
	});
}
