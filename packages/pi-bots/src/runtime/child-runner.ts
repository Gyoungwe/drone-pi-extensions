import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { getPiBotsPaths } from "../paths.js";
import { listHandoffs } from "../store/handoffs.js";
import { readRunRecord, upsertRunRecord } from "../store/runs.js";
import type {
	BotDefinition,
	HandoffBrief,
	HandoffVerdict,
	RunBudget,
	RunContext,
	RunRecord,
	RunStatus,
	SubagentUpdateDetails,
} from "../types.js";
import { DEFAULT_RUN_BUDGET } from "../types.js";
import {
	acquireSlot,
	buildChildPrompt,
	type ChildSessionHandle,
	forwardChildUsageToParent,
	spawnChildSession,
} from "./child-session.js";
import { checkDispatchGuards, effectivePermission, resolveEffectiveBrief, validateBrief } from "./guards.js";
import { getOrCreateRootCounters, getRuntimeState, type RootRunCounters } from "./state.js";

export type { ChildSessionHandle } from "./child-session.js";

export interface DispatchChildInput {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	targetBot: BotDefinition;
	task: string;
	brief?: Partial<HandoffBrief>;
	playbook?: string;
	reviewFiles?: string[];
	continueRunId?: string;
	rootRunId?: string;
	cwd?: string;
	requiredTools?: string[];
	source?: "interactive" | "channel" | "schedule";
	signal?: AbortSignal;
	onUpdate?: (details: SubagentUpdateDetails, text: string) => void;
	budget?: RunBudget;
}

export interface DispatchChildOutcome {
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	status: RunStatus;
	verdict?: HandoffVerdict;
	handoffId?: string;
	text: string;
	tokenUsage: number;
	details: SubagentUpdateDetails;
}

interface PreparedDispatch {
	runCtx: RunContext;
	runRecord: RunRecord;
	baseDetails: SubagentUpdateDetails;
	counters: RootRunCounters;
	agentDir: string;
	background: boolean;
	effectiveBrief?: HandoffBrief;
	previousSummary?: string;
}

function buildRunMetadata(options: {
	input: DispatchChildInput;
	parentSessionId: string;
	callerBotId: string;
	rootRunId: string;
	parentRunId?: string;
	callChain: string[];
	depth: number;
	round: number;
	parentHasUser: boolean;
	budget: RunBudget;
	effectiveBrief?: HandoffBrief;
}): { runCtx: RunContext; baseDetails: SubagentUpdateDetails; runRecord: RunRecord } {
	const {
		input,
		parentSessionId,
		callerBotId,
		rootRunId,
		parentRunId,
		callChain,
		depth,
		round,
		parentHasUser,
		budget,
		effectiveBrief,
	} = options;
	const runId = `run-${randomUUID().slice(0, 8)}`;
	const cwd = input.cwd ?? input.ctx.cwd;
	const runCtx: RunContext = {
		runId,
		rootRunId,
		...(parentRunId ? { parentRunId } : {}),
		sessionId: `child-${runId}`,
		parentSessionId,
		botId: input.targetBot.id,
		bot: input.targetBot,
		callChain: [...callChain, input.targetBot.id],
		depth,
		round,
		effectivePermission: effectivePermission(input.targetBot, depth, parentHasUser),
		parentHasUser,
		cwd,
		budget,
	};
	const baseDetails: SubagentUpdateDetails = {
		v: 1,
		runId,
		...(parentRunId ? { parentRunId } : {}),
		rootRunId,
		from: callerBotId,
		to: input.targetBot.id,
		depth,
		round,
		status: "running",
		...(input.source ? { source: input.source } : {}),
	};
	const runRecord: RunRecord = {
		v: 1,
		runId,
		rootRunId,
		...(parentRunId ? { parentRunId } : {}),
		sessionId: runCtx.sessionId,
		parentSessionId,
		from: callerBotId,
		to: input.targetBot.id,
		depth,
		round,
		status: "running",
		cwd,
		task: input.task,
		...(effectiveBrief ? { brief: effectiveBrief } : {}),
		...(input.source ? { source: input.source } : {}),
		tokenUsage: 0,
		startedAt: new Date().toISOString(),
	};
	return { runCtx, baseDetails, runRecord };
}

function resolveValidatedBrief(input: DispatchChildInput): HandoffBrief | undefined {
	const briefOpts = {
		continueRunId: input.continueRunId,
		playbook: input.playbook,
		task: input.task,
		reviewFiles: input.reviewFiles,
	};
	const briefError = validateBrief(input.targetBot, input.brief, briefOpts);
	if (briefError) throw new Error(briefError);
	return resolveEffectiveBrief(input.brief, briefOpts);
}

function prepareDispatch(input: DispatchChildInput): PreparedDispatch {
	const state = getRuntimeState();
	const parentSessionId = input.ctx.sessionManager.getSessionId();
	const parentRun = state.runContexts.get(parentSessionId);
	const parentIdentity = state.sessionIdentities.get(parentSessionId);
	const callerBotId = parentRun?.botId ?? parentIdentity?.botId ?? "main";
	const callerBot = parentRun?.bot ?? parentIdentity?.bot;
	const rootRunId = parentRun?.rootRunId ?? input.rootRunId ?? `root-${randomUUID().slice(0, 8)}`;
	const parentRunId = parentRun?.runId;
	const depth = (parentRun?.depth ?? 0) + 1;
	const callChain = parentRun ? [...parentRun.callChain] : [callerBotId];
	const counters = getOrCreateRootCounters(rootRunId);
	const pairKey = `${callerBotId}->${input.targetBot.id}`;
	const pairRoundCount = counters.pairRounds.get(pairKey) ?? 0;
	const activeInParent = state.activeByParent.get(parentSessionId) ?? 0;
	const budget = input.budget ?? parentRun?.budget ?? DEFAULT_RUN_BUDGET;

	const effectiveBrief = resolveValidatedBrief(input);
	const guardError = checkDispatchGuards({
		callerBotId,
		callerBot,
		targetBot: input.targetBot,
		callChain,
		depth,
		totalRuns: counters.totalRuns,
		activeInParent,
		pairRoundCount,
		totalTokens: counters.totalTokens,
		requiredTools: input.requiredTools,
		budget,
	});
	if (guardError) throw new Error(guardError);

	const round = pairRoundCount + 1;
	const background = input.source === "channel" || input.source === "schedule";
	const parentHasUser = parentRun ? false : input.ctx.hasUI && !background;
	const agentDir = getPiBotsPaths().agentDir;
	const previousRun = input.continueRunId ? readRunRecord(input.continueRunId, agentDir) : undefined;

	counters.totalRuns += 1;
	counters.pairRounds.set(pairKey, round);
	counters.activeByParent.set(parentSessionId, activeInParent + 1);
	state.activeByParent.set(parentSessionId, activeInParent + 1);

	const { runCtx, baseDetails, runRecord } = buildRunMetadata({
		input,
		parentSessionId,
		callerBotId,
		rootRunId,
		parentRunId,
		callChain,
		depth,
		round,
		parentHasUser,
		budget,
		effectiveBrief,
	});
	return {
		runCtx,
		runRecord,
		baseDetails,
		counters,
		agentDir,
		background,
		effectiveBrief,
		previousSummary: previousRun?.summary,
	};
}

function registerChildContext(input: DispatchChildInput, runCtx: RunContext): void {
	const state = getRuntimeState();
	state.runContexts.set(runCtx.sessionId, runCtx);
	state.parentBridges.set(runCtx.sessionId, {
		parentSessionId: runCtx.parentSessionId,
		hasUI: input.ctx.hasUI,
		ui: input.ctx.hasUI ? input.ctx.ui : undefined,
		sendSteer: (text) => {
			input.pi.sendUserMessage(`[subagent ${input.targetBot.id}] ${text}`, { deliverAs: "followUp" });
		},
	});
}

function rekeyChildContext(oldSessionId: string, newSessionId: string, runCtx: RunContext): void {
	if (oldSessionId === newSessionId) return;
	const state = getRuntimeState();
	state.runContexts.delete(oldSessionId);
	state.runContexts.set(newSessionId, { ...runCtx, sessionId: newSessionId });
	const bridge = state.parentBridges.get(oldSessionId);
	if (bridge) {
		state.parentBridges.delete(oldSessionId);
		state.parentBridges.set(newSessionId, bridge);
	}
}

function finalizeOutcome(
	input: DispatchChildInput,
	prepared: PreparedDispatch,
	actualSessionId: string,
	childHandle: ChildSessionHandle,
): DispatchChildOutcome {
	const { runCtx, runRecord, baseDetails, counters, agentDir } = prepared;
	const latestHandoff = listHandoffs({ runId: runCtx.runId }, agentDir)[0];
	const tokenUsage = childHandle.getTokenUsage?.() ?? 0;
	counters.totalTokens += tokenUsage;
	forwardChildUsageToParent(input.pi, childHandle, input.targetBot.id);
	const stopReason = childHandle.getLastStopReason?.();
	const errorMsg = childHandle.getLastErrorMessage?.();
	const aborted = Boolean(input.signal?.aborted || stopReason === "aborted");
	const hasError =
		!aborted &&
		!latestHandoff &&
		(stopReason === "error" || (typeof errorMsg === "string" && errorMsg.trim().length > 0));
	const status: RunStatus = aborted ? "aborted" : hasError ? "failed" : "completed";
	const rawText = latestHandoff?.summary ?? childHandle.getLastAssistantText?.() ?? "";
	const text = hasError ? (errorMsg?.trim() || rawText || "Subagent session failed").slice(0, 2000) : rawText;
	const finalDetails: SubagentUpdateDetails = {
		...baseDetails,
		status,
		...(latestHandoff ? { verdict: latestHandoff.verdict, handoffId: latestHandoff.id } : {}),
	};
	upsertRunRecord(
		{
			...runRecord,
			sessionId: actualSessionId,
			status,
			...(latestHandoff ? { verdict: latestHandoff.verdict, handoffId: latestHandoff.id } : {}),
			summary: text.slice(0, 2000),
			tokenUsage,
			finishedAt: new Date().toISOString(),
		},
		agentDir,
	);
	input.onUpdate?.(
		finalDetails,
		text || (status === "failed" ? "Subagent session failed" : `Completed ${input.targetBot.name}`),
	);
	return {
		runId: runCtx.runId,
		rootRunId: runCtx.rootRunId,
		...(runCtx.parentRunId ? { parentRunId: runCtx.parentRunId } : {}),
		status,
		...(latestHandoff ? { verdict: latestHandoff.verdict, handoffId: latestHandoff.id } : {}),
		text,
		tokenUsage,
		details: finalDetails,
	};
}

function rollbackDispatchReservation(prepared: PreparedDispatch): void {
	const { runCtx, baseDetails, counters } = prepared;
	const state = getRuntimeState();
	const remaining = Math.max(0, (state.activeByParent.get(runCtx.parentSessionId) ?? 1) - 1);
	state.activeByParent.set(runCtx.parentSessionId, remaining);
	counters.activeByParent.set(runCtx.parentSessionId, remaining);
	counters.totalRuns = Math.max(0, counters.totalRuns - 1);
	const pairKey = `${baseDetails.from}->${runCtx.botId}`;
	const prevRounds = Math.max(0, (counters.pairRounds.get(pairKey) ?? 1) - 1);
	counters.pairRounds.set(pairKey, prevRounds);
}

export async function dispatchChildBot(input: DispatchChildInput): Promise<DispatchChildOutcome> {
	const prepared = prepareDispatch(input);
	const { runCtx, runRecord, baseDetails, counters, agentDir, background, effectiveBrief, previousSummary } =
		prepared;
	const slot = await acquireSlot(input.pi.events, runCtx.runId, background);
	if (!slot.granted) {
		rollbackDispatchReservation(prepared);
		throw new Error(slot.reason ?? "No slot available.");
	}

	upsertRunRecord(runRecord, agentDir);
	input.onUpdate?.(baseDetails, `Dispatched ${input.targetBot.name} (${runCtx.runId})`);

	let childHandle: ChildSessionHandle | undefined;
	let actualSessionId = runCtx.sessionId;
	const onAbort = () => {
		void childHandle?.abort?.();
	};
	input.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		registerChildContext(input, runCtx);
		const promptSegments = input.targetBot.prompt ? [input.targetBot.prompt] : [];
		childHandle = await spawnChildSession({
			pi: input.pi,
			ctx: input.ctx,
			runCtx,
			promptSegments,
			continueRunId: input.continueRunId,
			agentDir,
		});
		actualSessionId = childHandle.sessionId;
		rekeyChildContext(runCtx.sessionId, actualSessionId, runCtx);
		await childHandle.prompt(
			buildChildPrompt({
				bot: input.targetBot,
				task: input.task,
				brief: effectiveBrief,
				playbook: input.playbook,
				reviewFiles: input.reviewFiles,
				previousSummary,
				source: input.source,
			}),
		);
		return finalizeOutcome(input, prepared, actualSessionId, childHandle);
	} catch (error) {
		const status: RunStatus = input.signal?.aborted ? "aborted" : "failed";
		const message = errorMessage(error);
		upsertRunRecord(
			{
				...runRecord,
				sessionId: actualSessionId,
				status,
				summary: message,
				finishedAt: new Date().toISOString(),
			},
			agentDir,
		);
		input.onUpdate?.({ ...baseDetails, status }, message);
		throw error;
	} finally {
		const state = getRuntimeState();
		input.signal?.removeEventListener("abort", onAbort);
		childHandle?.dispose?.();
		state.runContexts.delete(runCtx.sessionId);
		state.runContexts.delete(actualSessionId);
		state.parentBridges.delete(runCtx.sessionId);
		state.parentBridges.delete(actualSessionId);
		const remaining = Math.max(0, (state.activeByParent.get(runCtx.parentSessionId) ?? 1) - 1);
		state.activeByParent.set(runCtx.parentSessionId, remaining);
		counters.activeByParent.set(runCtx.parentSessionId, remaining);
		await slot.release();
	}
}
