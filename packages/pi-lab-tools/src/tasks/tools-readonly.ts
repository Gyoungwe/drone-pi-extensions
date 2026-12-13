import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { type BackgroundTaskSummary, DATA_COMPUTE_NAMESPACE } from "../contracts.js";
import {
	assertValidTaskId,
	listTaskRecords,
	readTaskOutputPage,
	readTaskRecord,
	type TaskOutputPage,
	toTaskSummary,
} from "./store-readonly.js";

const taskListParams = Type.Object(
	{
		status: Type.Optional(
			Type.Union([Type.Literal("running"), Type.Literal("all")], {
				description: 'Filter tasks by status: "running" or "all" (default "all")',
			}),
		),
	},
	{ additionalProperties: false },
);

const taskReadParams = Type.Object(
	{
		taskId: Type.String({ minLength: 1, maxLength: 80, description: "Background task ID" }),
		cursor: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "Optional byte offset for forward pagination through task output",
			}),
		),
		tailBytes: Type.Optional(
			Type.Integer({
				minimum: 64,
				maximum: 65_536,
				description: "Maximum UTF-8 bytes to return (default 16384)",
			}),
		),
	},
	{ additionalProperties: false },
);

export interface TaskListDetails {
	v: 1;
	statusFilter: "running" | "all";
	tasks: BackgroundTaskSummary[];
}

export interface TaskReadDetails extends BackgroundTaskSummary, TaskOutputPage {
	v: 1;
}

export interface TaskReadOnlyToolOptions {
	agentDir?: string;
}

export function makeTaskListTool(
	options: TaskReadOnlyToolOptions = {},
): ToolDefinition<typeof taskListParams, TaskListDetails> {
	return {
		name: "task_list",
		label: "Tasks · list",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"List background tasks for the current workspace/session, optionally filtered to running tasks.（查看后台任务列表）",
		promptSnippet: 'task_list({status?: "running" | "all"})',
		parameters: taskListParams,
		execute: async (_id, input, _signal, _update, ctx): Promise<AgentToolResult<TaskListDetails>> => {
			const statusFilter = input.status === "running" ? "running" : "all";
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			const records = listTaskRecords(
				{
					status: statusFilter,
					...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
					...(sessionId ? { sessionId } : {}),
				},
				options.agentDir,
			);
			const tasks = records.map(toTaskSummary);
			const lines =
				tasks.length === 0
					? `No ${statusFilter === "running" ? "running " : ""}background tasks.`
					: tasks
							.map(
								(task) =>
									`- ${task.taskId} [${task.status}] (${task.host}, ${task.elapsedMs}ms) ${task.title}`,
							)
							.join("\n");
			return {
				content: [{ type: "text", text: lines }],
				details: { v: 1, statusFilter, tasks },
			};
		},
	};
}

export function makeTaskReadTool(
	options: TaskReadOnlyToolOptions = {},
): ToolDefinition<typeof taskReadParams, TaskReadDetails> {
	return {
		name: "task_read",
		label: "Tasks · read",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Read background task status and sanitized UTF-8 output with tail or cursor pagination.（读取后台任务状态与日志输出）",
		promptSnippet: "task_read({taskId, cursor?, tailBytes?})",
		parameters: taskReadParams,
		execute: async (_id, input): Promise<AgentToolResult<TaskReadDetails>> => {
			const taskId = assertValidTaskId(input.taskId);
			const record = readTaskRecord(taskId, options.agentDir);
			if (!record) throw new Error(`Task not found: ${taskId}`);
			const summary = toTaskSummary(record);
			const page = readTaskOutputPage(
				taskId,
				{ cursor: input.cursor, tailBytes: input.tailBytes },
				options.agentDir,
			);
			const header = `${summary.taskId} [${summary.status}] ${summary.title} (${summary.host}, ${summary.elapsedMs}ms${summary.exitCode !== undefined && summary.exitCode !== null ? `, exit=${summary.exitCode}` : ""})`;
			const text = page.output ? `${header}\n${page.output}` : `${header}\n(no output)`;
			return {
				content: [{ type: "text", text }],
				details: { v: 1, ...summary, ...page },
			};
		},
	};
}
