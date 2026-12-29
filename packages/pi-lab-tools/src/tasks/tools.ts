import { resolve } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { type BackgroundTaskStatus, DATA_COMPUTE_NAMESPACE, type TaskExecutionMode } from "../contracts.js";
import { cancelBackgroundTask, startBackgroundTask, type TaskRunnerOptions } from "./runner.js";

const taskStartParams = Type.Object(
	{
		title: Type.String({
			minLength: 1,
			maxLength: 120,
			description: "Short human-readable task title displayed in running task badges",
		}),
		command: Type.String({
			minLength: 1,
			maxLength: 32_000,
			description: "Command to execute in the background",
		}),
		host: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description: 'Execution target: "local" (default) or a configured remote host alias',
			}),
		),
		cwd: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 2048,
				description: "Optional working directory (defaults to current workspace cwd)",
			}),
		),
		timeoutSeconds: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 86_400,
				description: "Optional wall-clock timeout in seconds",
			}),
		),
	},
	{ additionalProperties: false },
);

const taskCancelParams = Type.Object(
	{
		taskId: Type.String({ minLength: 1, maxLength: 80, description: "Background task ID to cancel" }),
	},
	{ additionalProperties: false },
);

export interface TaskStartDetails {
	v: 1;
	taskId: string;
	title: string;
	host: string;
	executionMode?: TaskExecutionMode;
	status: BackgroundTaskStatus;
	startedAt: string;
}

export interface TaskCancelDetails {
	v: 1;
	taskId: string;
	title: string;
	host: string;
	status: BackgroundTaskStatus;
	alreadyTerminal: boolean;
	elapsedMs: number;
	exitCode?: number | null;
}

export function makeTaskStartTool(
	options: TaskRunnerOptions = {},
): ToolDefinition<typeof taskStartParams, TaskStartDetails> {
	return {
		name: "task_start",
		label: "Tasks · start",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		description:
			"Start a background command locally (isolated process group) or on a configured remote host with a human-readable title.（启动后台计算任务）",
		promptSnippet: 'task_start({title, command, host?: "local" | "<alias>", cwd?, timeoutSeconds?})',
		parameters: taskStartParams,
		execute: async (_id, input, _signal, _update, ctx): Promise<AgentToolResult<TaskStartDetails>> => {
			const effectiveHost = input.host?.trim() || "local";
			const resolvedCwd =
				effectiveHost === "local" && input.cwd
					? resolve(ctx?.cwd ?? process.cwd(), input.cwd)
					: (input.cwd ?? ctx?.cwd);
			const record = await startBackgroundTask(
				{
					title: input.title,
					command: input.command,
					host: input.host,
					cwd: resolvedCwd,
					timeoutSeconds: input.timeoutSeconds,
					sessionId: ctx?.sessionManager?.getSessionId?.(),
				},
				{ ...options, ctx },
			);
			const modeTag =
				record.executionMode && record.executionMode !== "local"
					? `${record.host}, ${record.executionMode}`
					: record.host;
			return {
				content: [
					{
						type: "text",
						text: `Started background task ${record.taskId} [${modeTag}]: ${record.title}`,
					},
				],
				details: {
					v: 1,
					taskId: record.taskId,
					title: record.title,
					host: record.host,
					...(record.executionMode ? { executionMode: record.executionMode } : {}),
					status: record.status,
					startedAt: record.startedAt,
				},
			};
		},
	};
}

export function makeTaskCancelTool(
	options: Pick<TaskRunnerOptions, "events" | "agentDir"> = {},
): ToolDefinition<typeof taskCancelParams, TaskCancelDetails> {
	return {
		name: "task_cancel",
		label: "Tasks · cancel",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		description:
			"Cancel a running background task by terminating only its isolated process group (idempotent for finished tasks).（取消运行中的后台任务）",
		promptSnippet: "task_cancel({taskId})",
		parameters: taskCancelParams,
		execute: async (_id, input): Promise<AgentToolResult<TaskCancelDetails>> => {
			const { summary, alreadyTerminal } = await cancelBackgroundTask(input.taskId, options);
			const text = alreadyTerminal
				? `Task ${summary.taskId} already finished with status ${summary.status}.`
				: `Cancelled task ${summary.taskId}: ${summary.title}`;
			return {
				content: [{ type: "text", text }],
				details: {
					v: 1,
					taskId: summary.taskId,
					title: summary.title,
					host: summary.host,
					status: summary.status,
					alreadyTerminal,
					elapsedMs: summary.elapsedMs,
					...(summary.exitCode !== undefined ? { exitCode: summary.exitCode } : {}),
				},
			};
		},
	};
}
