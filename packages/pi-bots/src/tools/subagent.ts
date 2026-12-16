import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { discoverBots, findBotInRoster, verifyBundledBot } from "../discovery.js";
import { ensureBotApproved } from "../runtime/approval.js";
import { type DispatchChildOutcome, dispatchChildBot } from "../runtime/child-runner.js";
import { attachCapabilities, authorize, caller } from "../runtime/dispatch-access.js";
import { findLiveDispatch, sendToDispatch } from "../runtime/dispatch-coordinator.js";
import { readHandoff } from "../store/handoffs.js";
import type { HandoffBrief, SubagentUpdateDetails } from "../types.js";
import { mergeTaint, type Provenance } from "../types-envelope.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";
import { statusDetails } from "./subagent-control.js";

export const SUBAGENT_TOOL_NAME = "subagent";

export interface SubagentTaskItem {
	bot?: string;
	agent?: string;
	task?: string;
	message?: string;
	brief?: Partial<HandoffBrief>;
	playbook?: string;
	review_files?: string[];
	continue?: string;
	sessionId?: string;
	runId?: string;
	dispatchId?: string;
	attemptId?: string;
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

const SUBAGENT_PARAMETERS = {
	type: "object",
	properties: {
		bot: { type: "string", description: "Target bot id/name (omit when following up a live sessionId)." },
		agent: { type: "string" },
		task: { type: "string", description: "Task or follow-up message." },
		brief: BRIEF_SCHEMA,
		playbook: { type: "string" },
		review_files: { type: "array", items: { type: "string" } },
		mode: { type: "string", enum: ["single", "parallel", "chain"] },
		waitMode: { type: "string", enum: ["async", "bounded", "sync"] },
		waitMs: { type: "integer", minimum: 0, maximum: 120_000 },
		tasks: { type: "array", items: { type: "object" } },
		continue: { type: "string" },
		sessionId: { type: "string", description: "Live or persisted child sessionId to continue." },
		runId: { type: "string" },
		dispatchId: { type: "string" },
		attemptId: { type: "string" },
		resumeSessionFile: { type: "string" },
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
	provenance?: Provenance;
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
		...mergeTaint(options.provenance),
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
	signal?: AbortSignal;
	emitProgress: (details: SubagentUpdateDetails, text: string) => void;
	waitMode?: SubagentParams["waitMode"];
	waitMs?: number;
}) {
	const results = await Promise.allSettled(
		options.tasks.map((item) =>
			runSingleTask({
				pi: options.pi,
				ctx: options.ctx,
				item,
				signal: options.signal,
				onUpdate: options.emitProgress,
				waitMode: options.waitMode,
				waitMs: options.waitMs,
			}),
		),
	);
	const outcomes = results.map((result, index) =>
		result.status === "fulfilled"
			? result.value
			: {
					status: "failed" as const,
					text: errorMessage(result.reason),
					details: {
						to: options.tasks[index].bot ?? options.tasks[index].agent,
						status: "failed",
						error: errorMessage(result.reason),
					},
				},
	);
	const allFailed = outcomes.length > 0 && outcomes.every((o) => o.status === "failed");
	return {
		content: [
			{
				type: "text" as const,
				text: outcomes
					.map(
						(outcome) =>
							`[${outcome.details.to}] ${"runId" in outcome ? formatOutcome(outcome) : outcome.text}`,
					)
					.join("\n\n"),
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
	signal?: AbortSignal;
	emitProgress: (details: SubagentUpdateDetails, text: string) => void;
	waitMode?: SubagentParams["waitMode"];
	waitMs?: number;
}) {
	const chainOutcomes: DispatchChildOutcome[] = [];
	let previousOutput = "";
	let provenance: Provenance = {};
	let chainFailed = false;
	for (const item of options.tasks) {
		const taskWithPrev = previousOutput
			? `${item.task}\n\nPrevious handoff references (read artifacts on demand):\n${previousOutput}`
			: item.task;
		const outcome = await runSingleTask({
			pi: options.pi,
			ctx: options.ctx,
			item: { ...item, task: taskWithPrev },
			displayTask: item.task,
			provenance,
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
		const receipt = outcome.handoffId ? readHandoff(outcome.handoffId) : undefined;
		provenance = mergeTaint(provenance, outcome, outcome.details, receipt);
		previousOutput = JSON.stringify({
			handoffId: outcome.handoffId,
			paths: receipt?.artifacts?.map((item) => item.path),
			reportPath: receipt?.reportPath,
			...provenance,
		});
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

async function followUpLiveDispatch(params: SubagentParams, ctx: ExtensionContext) {
	if (!params.sessionId && !params.runId && !params.dispatchId) return undefined;
	const target = findLiveDispatch({
		sessionId: params.sessionId,
		runId: params.runId,
		dispatchId: params.dispatchId,
	});
	if (!target) {
		const hasBotTarget = Boolean((params.bot ?? params.agent ?? "").trim());
		if (params.runId || params.dispatchId || (!hasBotTarget && !params.resumeSessionFile)) {
			throw new Error("No live child session matched that run.");
		}
		return undefined;
	}
	const text = (params.task ?? params.message ?? "").trim();
	if (!text) throw new Error('subagent follow-up requires a non-empty "task".');
	authorize(ctx, target.record, params);
	const record = await sendToDispatch(target, text, "parent", caller(ctx.sessionManager.getSessionId()).run);
	if (!record) {
		throw new Error(`Run ${target.record.runId} is not accepting messages in state ${target.record.state}.`);
	}
	const details = statusDetails(record);
	return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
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
	const hasForgedIdentity = (value: unknown) =>
		Boolean(value && typeof value === "object" && ("sender" in value || "from" in value));
	if (
		hasForgedIdentity(params) ||
		(Array.isArray(params.tasks) && params.tasks.some((item) => hasForgedIdentity(item)))
	)
		throw new Error("Cannot forge sender identity.");
	const caps = caller(options.ctx.sessionManager.getSessionId());
	if (!caps.exec || !caps.egress) throw new Error("Read-only bot cannot dispatch.");
	const mode = params.mode ?? "single";
	const emitProgress = (details: SubagentUpdateDetails, text: string) => {
		options.onUpdate?.({ content: [{ type: "text", text }], details });
	};
	if (mode === "single") {
		const followUp = await followUpLiveDispatch(params, options.ctx);
		if (followUp) return followUp;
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
	if (mode === "parallel") {
		return runParallelTasks({
			pi: options.pi,
			ctx: options.ctx,
			tasks,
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
		signal: options.signal,
		emitProgress,
		waitMode: params.waitMode,
		waitMs: params.waitMs,
	});
}

export function makeSubagentTool(pi: ExtensionAPI): ToolDefinition {
	attachCapabilities(pi);
	return {
		name: SUBAGENT_TOOL_NAME,
		label: "Bots · subagent",
		description:
			"Dispatch child bots (single/parallel/chain) or pass sessionId/runId to follow up a live child. Use subagent_control for status/wait/stop; do not sleep-poll.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: SUBAGENT_PARAMETERS,
		execute: async (_id, rawParams, signal, onUpdate, ctx) =>
			executeSubagent({ pi, rawParams, signal, onUpdate, ctx }),
	};
}
