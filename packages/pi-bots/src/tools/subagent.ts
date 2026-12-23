import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { discoverBots, findBotInRoster, verifyBundledBot } from "../discovery.js";
import { ensureBotApproved } from "../runtime/approval.js";
import { runParallelBatchWithBarrier } from "../runtime/batch-barrier.js";
import { type DispatchChildOutcome, dispatchChildBot } from "../runtime/child-runner.js";
import { attachCapabilities, authorize, caller } from "../runtime/dispatch-access.js";
import { findLiveDispatch, sendToDispatch } from "../runtime/dispatch-coordinator.js";
import { readHandoff } from "../store/handoffs.js";
import { inheritPlanIdOnTasks, prepareParallelPlanBindings } from "../swarm/auto-bind.js";
import type { HandoffBrief, RunBudget, SubagentUpdateDetails } from "../types.js";
import { formatChildOutputWithProvenance, mergeTaint, type Provenance } from "../types-envelope.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";
import { statusDetails } from "./subagent-control.js";
import {
	assertEphemeralItemShape,
	buildEphemeralForDispatch,
	type EphemeralMemberSync,
	type EphemeralRoleInput,
	isChildCallerSession,
	resolveStaticMemberSyncTarget,
	SUBAGENT_PARAMETERS,
	trySyncEphemeralMember,
	trySyncMemberStart,
	withMemberSyncError,
} from "./subagent-ephemeral.js";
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
	planId?: string;
	ticketId?: string;
	useCompositeMemberId?: boolean;
	required_tools?: string[];
	ephemeralRole?: EphemeralRoleInput;
}
export interface SubagentParams extends SubagentTaskItem {
	mode?: "single" | "parallel" | "chain";
	waitMode?: "async" | "bounded" | "sync";
	waitMs?: number;
	budget?: Partial<RunBudget>;
	tasks?: SubagentTaskItem[];
}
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
function buildMemberCallbacks(
	memberTarget: ReturnType<typeof resolveStaticMemberSyncTarget>,
	sync: EphemeralMemberSync | undefined,
	dispatchToken: string | undefined,
	onBatchSettled: ((outcome: DispatchChildOutcome) => void) | undefined,
) {
	return {
		onSessionBound: memberTarget
			? (sid: string) =>
					void trySyncEphemeralMember(() => sync?.onSessionBound?.(memberTarget, sid, dispatchToken))
			: undefined,
		onSettled:
			memberTarget || onBatchSettled
				? (settled: DispatchChildOutcome) => {
						if (memberTarget)
							trySyncEphemeralMember(() => sync?.onFinish(memberTarget, settled, dispatchToken));
						onBatchSettled?.(settled);
					}
				: undefined,
	};
}
interface SharedDispatchOptions {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	signal?: AbortSignal;
	waitMode?: SubagentParams["waitMode"];
	waitMs?: number;
	budget?: Partial<RunBudget>;
	ephemeralMemberSync?: EphemeralMemberSync;
}
async function resolveTaskTarget(
	options: SharedDispatchOptions & { item: SubagentTaskItem; provenance?: Provenance },
) {
	const { ephemeralRole } = options.item;
	const ephemeral = ephemeralRole
		? await buildEphemeralForDispatch({ ...options, item: { ...options.item, ephemeralRole } })
		: undefined;
	const botQuery = (options.item.bot ?? options.item.agent ?? ephemeral?.bot.id ?? "").trim();
	if (!botQuery) throw new Error('subagent requires a "bot" (or "agent") identifier or "ephemeralRole".');
	const task = options.item.task?.trim();
	if (!task) throw new Error('subagent requires a non-empty "task".');
	const targetBot =
		ephemeral?.bot ?? (await resolveAndApproveBot({ pi: options.pi, ctx: options.ctx, botQuery }));
	const memberTarget =
		ephemeral ??
		resolveStaticMemberSyncTarget(
			options.item,
			targetBot,
			options.ctx,
			options.provenance,
			options.ephemeralMemberSync?.resolveAutoBind,
		);
	return { targetBot, memberTarget, task };
}
async function runSingleTask(
	options: SharedDispatchOptions & {
		item: SubagentTaskItem;
		displayTask?: string;
		provenance?: Provenance;
		rootRunId?: string;
		onUpdate?: (details: SubagentUpdateDetails, text: string) => void;
		batchId?: string;
		batchSize?: number;
		onBatchSettled?: (outcome: DispatchChildOutcome) => void;
	},
): Promise<DispatchChildOutcome> {
	const { targetBot, memberTarget, task } = await resolveTaskTarget(options);
	const sync = options.ephemeralMemberSync;
	const dispatchToken = memberTarget ? randomUUID() : undefined;
	const startError = memberTarget
		? trySyncMemberStart(() => sync?.onStart(memberTarget, dispatchToken))
		: undefined;
	try {
		const outcome = await dispatchChildBot({
			...mergeTaint(options.provenance, memberTarget?.sessionTaint),
			pi: options.pi,
			ctx: options.ctx,
			targetBot,
			task,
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
			budget: options.budget,
			planId: memberTarget?.planId,
			dispatchToken,
			batchId: options.batchId,
			batchSize: options.batchSize,
			...buildMemberCallbacks(memberTarget, sync, dispatchToken, options.onBatchSettled),
		});
		const finishError =
			memberTarget && outcome.state !== "running"
				? trySyncEphemeralMember(() => sync?.onFinish(memberTarget, outcome, dispatchToken))
				: undefined;
		return withMemberSyncError(outcome, startError, finishError);
	} catch (error) {
		const failed = { status: "failed" as const, text: errorMessage(error) };
		const finishError = memberTarget
			? trySyncEphemeralMember(() => sync?.onFinish(memberTarget, failed, dispatchToken))
			: undefined;
		if (!finishError) throw error;
		throw new Error(`${failed.text} (swarm member sync failed: ${finishError})`, { cause: error });
	}
}
interface BatchOptions extends SharedDispatchOptions {
	tasks: SubagentTaskItem[];
	topPlanId?: string;
	emitProgress: (details: SubagentUpdateDetails, text: string) => void;
}
async function runParallelTasks(options: BatchOptions) {
	const { emitProgress: onUpdate, tasks: rawTasks, topPlanId, ...shared } = options;
	const tasks = prepareParallelPlanBindings({
		tasks: rawTasks,
		topPlanId,
		cwd: shared.ctx.cwd,
		isChild: isChildCallerSession(shared.ctx),
		resolveAutoBind: shared.ephemeralMemberSync?.resolveAutoBind,
	});
	const botIds = tasks.map((item) => item.bot ?? item.agent ?? item.ephemeralRole?.id ?? "unknown");
	return runParallelBatchWithBarrier({
		batchId: tasks.length > 1 ? `batch-${randomUUID().slice(0, 8)}` : undefined,
		parentSessionId: shared.ctx.sessionManager.getSessionId(),
		pi: shared.pi,
		tasks,
		botIds,
		runItem: (item, _index, batch) =>
			runSingleTask({
				...shared,
				item,
				onUpdate,
				batchId: batch?.batchId,
				batchSize: batch?.batchSize,
				onBatchSettled: batch?.onSettled,
			}),
		formatError: (reason, botId) => ({
			status: "failed" as const,
			text: errorMessage(reason),
			details: { to: botId, status: "failed", error: errorMessage(reason) },
		}),
		formatOutcome,
	});
}
async function runChainTasks(options: BatchOptions) {
	const { emitProgress: onUpdate, tasks: rawTasks, topPlanId, ...shared } = options;
	const tasks = inheritPlanIdOnTasks(rawTasks, topPlanId);
	const chainOutcomes: DispatchChildOutcome[] = [];
	let previousOutput = "";
	let provenance: Provenance = {};
	let chainFailed = false;
	for (const item of tasks) {
		const taskWithPrev = previousOutput
			? `${item.task}\n\nPrevious handoff references (read artifacts on demand):\n${previousOutput}`
			: item.task;
		const outcome = await runSingleTask({
			...shared,
			item: { ...item, task: taskWithPrev },
			displayTask: item.task,
			provenance,
			onUpdate,
		});
		chainOutcomes.push(outcome);
		if (outcome.status === "failed") {
			chainFailed = true;
			break;
		}
		if (outcome.status !== "completed") break;
		const receipt = outcome.handoffId ? readHandoff(outcome.handoffId) : undefined;
		provenance = mergeTaint(provenance, outcome, outcome.details, receipt);
		previousOutput = JSON.stringify({
			handoffId: outcome.handoffId,
			paths: receipt?.artifacts?.map((a) => a.path),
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
	const finalText = pending
		? fallbackText
		: formatChildOutputWithProvenance(last?.text || fallbackText, mergeTaint(provenance, last));
	return {
		content: [{ type: "text" as const, text: finalText }],
		details: { v: 1, mode: "chain", runs: chainOutcomes.map((o) => o.details) },
		...(chainFailed ? { isError: true } : {}),
	};
}
function formatOutcome(outcome: DispatchChildOutcome): string {
	if (outcome.state === "running") {
		return `Child remains running in the background (${outcome.dispatchId}, run ${outcome.runId}, session ${outcome.sessionId}). It will report when finished or blocked; do not sleep-poll.`;
	}
	const body =
		outcome.state === "needs_input"
			? `Child needs input (run ${outcome.runId}, session ${outcome.sessionId}): ${outcome.text}`
			: outcome.text || `Run ${outcome.runId} finished (${outcome.status}).`;
	return formatChildOutputWithProvenance(body, outcome);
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
		if (params.runId || params.dispatchId || (!hasBotTarget && !params.resumeSessionFile))
			throw new Error("No live child session matched that run.");
		return undefined;
	}
	const text = (params.task ?? params.message ?? "").trim();
	if (!text) throw new Error('subagent follow-up requires a non-empty "task".');
	authorize(ctx, target.record, params);
	const record = await sendToDispatch(target, text, "parent", caller(ctx.sessionManager.getSessionId()).run);
	if (!record)
		throw new Error(`Run ${target.record.runId} is not accepting messages in state ${target.record.state}.`);
	const details = statusDetails(record);
	const textOut = formatChildOutputWithProvenance(JSON.stringify(details, null, 2), record);
	return { content: [{ type: "text" as const, text: textOut }], details };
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
	ephemeralMemberSync?: EphemeralMemberSync;
}) {
	const conflict = detectSubagentConflict(options.pi);
	if (conflict) throw new Error(conflict);
	const params = (options.rawParams ?? {}) as SubagentParams;
	const hasForged = (v: unknown) => Boolean(v && typeof v === "object" && ("sender" in v || "from" in v));
	if (hasForged(params) || (Array.isArray(params.tasks) && params.tasks.some(hasForged)))
		throw new Error("Cannot forge sender identity.");
	const caps = caller(options.ctx.sessionManager.getSessionId());
	if (!caps.exec || !caps.egress) throw new Error("Read-only bot cannot dispatch.");
	const mode = params.mode ?? "single";
	const emitProgress = (details: SubagentUpdateDetails, text: string) =>
		options.onUpdate?.({ content: [{ type: "text", text }], details });
	const shared = {
		pi: options.pi,
		ctx: options.ctx,
		signal: options.signal,
		waitMode: params.waitMode,
		waitMs: params.waitMs,
		budget: params.budget,
		ephemeralMemberSync: options.ephemeralMemberSync,
	};
	if (mode === "single") {
		if (params.ephemeralRole) assertEphemeralItemShape(params);
		const followUp = await followUpLiveDispatch(params, options.ctx);
		if (followUp) return followUp;
		const { useCompositeMemberId: _ignored, ...singleItem } = params;
		const outcome = await runSingleTask({ ...shared, item: singleItem, onUpdate: emitProgress });
		return {
			content: [{ type: "text" as const, text: formatOutcome(outcome) }],
			details: outcome.details,
			...(outcome.status === "failed" ? { isError: true } : {}),
		};
	}
	const tasks = Array.isArray(params.tasks) ? params.tasks : [];
	if (tasks.length === 0) throw new Error(`subagent mode "${mode}" requires a non-empty "tasks" array.`);
	const batch: BatchOptions = { ...shared, tasks, topPlanId: params.planId, emitProgress };
	return mode === "parallel" ? runParallelTasks(batch) : runChainTasks(batch);
}
export function makeSubagentTool(
	pi: ExtensionAPI,
	options?: { ephemeralMemberSync?: EphemeralMemberSync },
): ToolDefinition {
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
			executeSubagent({
				pi,
				rawParams,
				signal,
				onUpdate,
				ctx,
				ephemeralMemberSync: options?.ephemeralMemberSync,
			}),
	};
}
