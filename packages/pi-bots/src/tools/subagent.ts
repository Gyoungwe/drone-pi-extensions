import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { discoverBots, findBotInRoster, verifyBundledBot } from "../discovery.js";
import { ensureBotApproved } from "../runtime/approval.js";
import { type DispatchChildOutcome, dispatchChildBot } from "../runtime/child-runner.js";
import type { HandoffBrief, SubagentUpdateDetails } from "../types.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

export const SUBAGENT_TOOL_NAME = "subagent";

export interface SubagentTaskItem {
	bot?: string;
	agent?: string;
	task: string;
	brief?: Partial<HandoffBrief>;
	playbook?: string;
	review_files?: string[];
	continue?: string;
	sessionId?: string;
	resumeSessionFile?: string;
	cwd?: string;
	required_tools?: string[];
}

export interface SubagentParams extends SubagentTaskItem {
	mode?: "single" | "parallel" | "chain";
	waitMode?: "async" | "bounded" | "sync";
	waitMs?: number;
	tasks?: SubagentTaskItem[];
}

const BRIEF_SCHEMA = {
	type: "object",
	description: "For explicit bot dispatch supply both task and brief. All five brief fields are strings.",
	required: ["goal", "scope", "acceptance", "verify", "report"],
	properties: {
		goal: { type: "string" },
		scope: { type: "string" },
		acceptance: { type: "string" },
		verify: { type: "string" },
		report: { type: "string" },
	},
	additionalProperties: false,
};

const TASK_ITEM_SCHEMA = {
	type: "object",
	properties: {
		bot: { type: "string" },
		agent: { type: "string" },
		task: { type: "string" },
		brief: BRIEF_SCHEMA,
		playbook: { type: "string" },
		review_files: { type: "array", items: { type: "string" } },
		continue: { type: "string" },
		sessionId: { type: "string" },
		resumeSessionFile: { type: "string" },
		cwd: { type: "string" },
		required_tools: { type: "array", items: { type: "string" } },
	},
	additionalProperties: false,
};

const SUBAGENT_PARAMETERS = {
	type: "object",
	properties: {
		bot: { type: "string", description: "Target bot id or name." },
		agent: { type: "string", description: "Alias for bot." },
		task: { type: "string", description: "Required for single dispatch, in addition to brief." },
		brief: BRIEF_SCHEMA,
		playbook: { type: "string" },
		review_files: { type: "array", items: { type: "string" } },
		mode: { type: "string", enum: ["single", "parallel", "chain"] },
		waitMode: { type: "string", enum: ["async", "bounded", "sync"] },
		waitMs: { type: "integer", minimum: 0, maximum: 120_000 },
		tasks: { type: "array", items: TASK_ITEM_SCHEMA },
		continue: { type: "string", description: "Finished runId to follow up on." },
		sessionId: {
			type: "string",
			description: "Resume an existing child session id when supported by the host.",
		},
		resumeSessionFile: { type: "string", description: "Resume the same persisted child session file." },
		cwd: { type: "string" },
		required_tools: { type: "array", items: { type: "string" } },
	},
	additionalProperties: false,
};

export function detectSubagentConflict(pi: ExtensionAPI): string | undefined {
	const matches = pi.getAllTools().filter((tool) => tool.name === SUBAGENT_TOOL_NAME);
	if (matches.length <= 1) return undefined;
	return (
		'Tool name conflict detected: multiple extensions registered "subagent" ' +
		"(e.g. @gyoungwe/pi-bots and pi-subagents). Please disable one of them in your Pi settings."
	);
}

async function resolveAndApproveBot(options: { pi: ExtensionAPI; ctx: ExtensionContext; botQuery: string }) {
	const roster = await discoverBots({
		cwd: options.ctx.cwd,
		projectTrusted: options.ctx.isProjectTrusted(),
		events: options.pi.events,
	});
	const found = findBotInRoster(roster, options.botQuery);
	if (!found) {
		const available = roster.map((b) => b.id).join(", ") || "(none)";
		throw new Error(`Bot "${options.botQuery}" not found. Available bots: ${available}`);
	}
	const verified = await verifyBundledBot(found, options.pi.events);
	const approval = await ensureBotApproved({
		bot: verified,
		events: options.pi.events,
		hasUI: options.ctx.hasUI,
		ui: options.ctx.hasUI ? options.ctx.ui : undefined,
	});
	if (!approval.approved) throw new Error(approval.reason ?? `Bot "${verified.id}" was not approved.`);
	return verified;
}

async function runSingleTask(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	item: SubagentTaskItem;
	displayTask?: string;
	rootRunId?: string;
	signal?: AbortSignal;
	onUpdate?: (details: SubagentUpdateDetails, text: string) => void;
	waitMode?: SubagentParams["waitMode"];
	waitMs?: number;
}): Promise<DispatchChildOutcome> {
	const botQuery = (options.item.bot ?? options.item.agent ?? "").trim();
	if (!botQuery) throw new Error('subagent requires a "bot" (or "agent") identifier.');
	if (!options.item.task || options.item.task.trim().length === 0) {
		throw new Error('subagent requires a non-empty "task".');
	}
	const targetBot = await resolveAndApproveBot({ pi: options.pi, ctx: options.ctx, botQuery });
	return dispatchChildBot({
		pi: options.pi,
		ctx: options.ctx,
		targetBot,
		task: options.item.task.trim(),
		displayTask: options.displayTask,
		brief: options.item.brief,
		playbook: options.item.playbook,
		reviewFiles: options.item.review_files,
		continueRunId: options.item.continue,
		sessionId: options.item.sessionId,
		resumeSessionFile: options.item.resumeSessionFile,
		rootRunId: options.rootRunId,
		cwd: options.item.cwd,
		requiredTools: options.item.required_tools,
		signal: options.signal,
		onUpdate: options.onUpdate,
		waitMode: options.waitMode,
		waitMs: options.waitMs,
	});
}

async function runParallelTasks(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	tasks: SubagentTaskItem[];
	batchRootRunId: string;
	signal?: AbortSignal;
	emitProgress: (details: SubagentUpdateDetails, text: string) => void;
	waitMode?: SubagentParams["waitMode"];
	waitMs?: number;
}) {
	const outcomes = await Promise.all(
		options.tasks.map((item) =>
			runSingleTask({
				pi: options.pi,
				ctx: options.ctx,
				item,
				rootRunId: options.batchRootRunId,
				signal: options.signal,
				onUpdate: options.emitProgress,
				waitMode: options.waitMode,
				waitMs: options.waitMs,
			}),
		),
	);
	const allFailed = outcomes.length > 0 && outcomes.every((o) => o.status === "failed");
	return {
		content: [
			{
				type: "text" as const,
				text: outcomes.map((outcome) => `[${outcome.details.to}] ${formatOutcome(outcome)}`).join("\n\n"),
			},
		],
		details: { v: 1, mode: "parallel", runs: outcomes.map((o) => o.details) },
		...(allFailed ? { isError: true } : {}),
	};
}

async function runChainTasks(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	tasks: SubagentTaskItem[];
	batchRootRunId: string;
	signal?: AbortSignal;
	emitProgress: (details: SubagentUpdateDetails, text: string) => void;
	waitMode?: SubagentParams["waitMode"];
	waitMs?: number;
}) {
	const chainOutcomes: DispatchChildOutcome[] = [];
	let previousOutput = "";
	let chainFailed = false;
	for (const item of options.tasks) {
		const taskWithPrev = previousOutput
			? `${item.task}\n\nPrevious step output:\n${previousOutput}`
			: item.task;
		const outcome = await runSingleTask({
			pi: options.pi,
			ctx: options.ctx,
			item: { ...item, task: taskWithPrev },
			displayTask: item.task,
			rootRunId: options.batchRootRunId,
			signal: options.signal,
			onUpdate: options.emitProgress,
			waitMode: options.waitMode,
			waitMs: options.waitMs,
		});
		chainOutcomes.push(outcome);
		if (outcome.status === "failed") {
			chainFailed = true;
			break;
		}
		if (outcome.status !== "completed") {
			break;
		}
		previousOutput = outcome.text;
	}
	const last = chainOutcomes.at(-1);
	const fallbackText = chainFailed
		? "Chain failed."
		: last?.status === "aborted"
			? "Chain aborted."
			: last?.state === "needs_input"
				? `Chain paused at ${last.runId}; it needs input before remaining steps can run.`
				: last?.state === "running"
					? `Chain step ${last.runId} is still running; remaining steps were not dispatched.`
					: "Chain completed.";
	const pending = last?.state === "running" || last?.state === "needs_input";
	return {
		content: [{ type: "text" as const, text: pending ? fallbackText : last?.text || fallbackText }],
		details: { v: 1, mode: "chain", runs: chainOutcomes.map((o) => o.details) },
		...(chainFailed ? { isError: true } : {}),
	};
}

function formatOutcome(outcome: DispatchChildOutcome): string {
	if (outcome.state === "running") {
		return `Child remains running in the background (${outcome.dispatchId}, run ${outcome.runId}, session ${outcome.sessionId}). It will report when finished or blocked; do not sleep-poll.`;
	}
	if (outcome.state === "needs_input") {
		return `Child needs input (run ${outcome.runId}, session ${outcome.sessionId}): ${outcome.text}`;
	}
	return outcome.text || `Run ${outcome.runId} finished (${outcome.status}).`;
}

async function executeSubagent(options: {
	pi: ExtensionAPI;
	rawParams: unknown;
	signal?: AbortSignal;
	onUpdate?: (partial: {
		content: Array<{ type: "text"; text: string }>;
		details: SubagentUpdateDetails;
	}) => void;
	ctx: ExtensionContext;
}) {
	const conflict = detectSubagentConflict(options.pi);
	if (conflict) throw new Error(conflict);
	const params = (options.rawParams ?? {}) as SubagentParams;
	const mode = params.mode ?? "single";
	const emitProgress = (details: SubagentUpdateDetails, text: string) => {
		options.onUpdate?.({ content: [{ type: "text", text }], details });
	};
	if (mode === "single") {
		const outcome = await runSingleTask({
			pi: options.pi,
			ctx: options.ctx,
			item: params,
			signal: options.signal,
			onUpdate: emitProgress,
			waitMode: params.waitMode,
			waitMs: params.waitMs,
		});
		return {
			content: [{ type: "text" as const, text: formatOutcome(outcome) }],
			details: outcome.details,
			...(outcome.status === "failed" ? { isError: true } : {}),
		};
	}
	const tasks = Array.isArray(params.tasks) ? params.tasks : [];
	if (tasks.length === 0) throw new Error(`subagent mode "${mode}" requires a non-empty "tasks" array.`);
	const batchRootRunId = `root-${randomUUID().slice(0, 8)}`;
	if (mode === "parallel") {
		return runParallelTasks({
			pi: options.pi,
			ctx: options.ctx,
			tasks,
			batchRootRunId,
			signal: options.signal,
			emitProgress,
			waitMode: params.waitMode,
			waitMs: params.waitMs,
		});
	}
	return runChainTasks({
		pi: options.pi,
		ctx: options.ctx,
		tasks,
		batchRootRunId,
		signal: options.signal,
		emitProgress,
		waitMode: params.waitMode,
		waitMs: params.waitMs,
	});
}

export function makeSubagentTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: SUBAGENT_TOOL_NAME,
		label: "Bots · subagent",
		description:
			"Dispatch bots with a short bounded wait by default. Use waitMode=async for immediate handles; a running result continues in the background. Use subagent_status or subagent_wait only when needed, and subagent_send to continue the same live child; do not sleep-poll.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: SUBAGENT_PARAMETERS,
		execute: async (_id, rawParams, signal, onUpdate, ctx) =>
			executeSubagent({ pi, rawParams, signal, onUpdate, ctx }),
	};
}
