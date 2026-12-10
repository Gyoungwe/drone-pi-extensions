import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getPiBotsPaths } from "../paths.js";
import { listRunRecords, readRunRecord } from "../store/runs.js";
import type {
	BotDefinition,
	HandoffBrief,
	RunBudget,
	RunContext,
	RunRecord,
	SubagentUpdateDetails,
} from "../types.js";
import { DEFAULT_RUN_BUDGET } from "../types.js";
import { acquireSlot, buildChildDispatchDetails } from "./child-session.js";
import { checkDispatchGuards, effectivePermission, resolveEffectiveBrief, validateBrief } from "./guards.js";
import { getOrCreateRootCounters, getRuntimeState, type RootRunCounters } from "./state.js";

export interface DispatchChildInput {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	targetBot: BotDefinition;
	task: string;
	displayTask?: string;
	brief?: Partial<HandoffBrief>;
	playbook?: string;
	reviewFiles?: string[];
	continueRunId?: string;
	sessionId?: string;
	resumeSessionFile?: string;
	rootRunId?: string;
	cwd?: string;
	requiredTools?: string[];
	source?: "interactive" | "channel" | "schedule";
	signal?: AbortSignal;
	onUpdate?: (details: SubagentUpdateDetails, text: string) => void;
	budget?: RunBudget;
	waitMode?: "async" | "bounded" | "sync";
	waitMs?: number;
	stallAfterMs?: number;
}

export interface PreparedDispatch {
	runCtx: RunContext;
	runRecord: RunRecord;
	baseDetails: SubagentUpdateDetails;
	counters: RootRunCounters;
	agentDir: string;
	background: boolean;
	effectiveBrief?: HandoffBrief;
	previousSummary?: string;
	resumeSessionFile?: string;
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
}): Omit<PreparedDispatch, "counters" | "agentDir" | "background" | "previousSummary"> {
	const { input, parentSessionId, callerBotId, rootRunId, parentRunId, callChain, depth, round } = options;
	const dispatchId = `dispatch-${randomUUID().slice(0, 8)}`;
	const runId = `run-${randomUUID().slice(0, 8)}`;
	const cwd = input.cwd ?? input.ctx.cwd;
	const sessionId = input.sessionId ?? `child-${runId}`;
	const runCtx: RunContext = {
		runId,
		dispatchId,
		rootRunId,
		...(parentRunId ? { parentRunId } : {}),
		sessionId,
		parentSessionId,
		botId: input.targetBot.id,
		bot: input.targetBot,
		callChain: [...callChain, input.targetBot.id],
		depth,
		round,
		effectivePermission: effectivePermission(input.targetBot, depth, options.parentHasUser),
		parentHasUser: options.parentHasUser,
		cwd,
		budget: options.budget,
	};
	const baseDetails = buildChildDispatchDetails(
		{
			v: 1,
			runId,
			dispatchId,
			sessionId,
			...(parentRunId ? { parentRunId } : {}),
			rootRunId,
			from: callerBotId,
			to: input.targetBot.id,
			depth,
			round,
			status: "running",
			state: "queued",
			revision: 0,
			...(input.source ? { source: input.source } : {}),
		},
		{ ...input, brief: options.effectiveBrief },
	);
	const runRecord: RunRecord = {
		v: 1,
		runId,
		dispatchId,
		rootRunId,
		...(parentRunId ? { parentRunId } : {}),
		sessionId,
		parentSessionId,
		from: callerBotId,
		to: input.targetBot.id,
		depth,
		round,
		status: "running",
		state: "queued",
		revision: 0,
		cwd,
		task: input.task,
		...(options.effectiveBrief ? { brief: options.effectiveBrief } : {}),
		...(input.source ? { source: input.source } : {}),
		tokenUsage: 0,
		startedAt: new Date().toISOString(),
	};
	return { runCtx, runRecord, baseDetails };
}

function resolveValidatedBrief(input: DispatchChildInput): HandoffBrief | undefined {
	const briefOpts = {
		continueRunId: input.continueRunId,
		playbook: input.playbook,
		task: input.task,
		reviewFiles: input.reviewFiles,
	};
	const error = validateBrief(input.targetBot, input.brief, briefOpts);
	if (error) throw new Error(error);
	return resolveEffectiveBrief(input.brief, briefOpts);
}

export function prepareDispatch(input: DispatchChildInput): PreparedDispatch {
	const state = getRuntimeState();
	const parentSessionId = input.ctx.sessionManager.getSessionId();
	const parentRun = state.runContexts.get(parentSessionId);
	const identity = state.sessionIdentities.get(parentSessionId);
	const callerBotId = parentRun?.botId ?? identity?.botId ?? "main";
	const callerBot = parentRun?.bot ?? identity?.bot;
	const rootRunId = parentRun?.rootRunId ?? input.rootRunId ?? `root-${randomUUID().slice(0, 8)}`;
	const parentRunId = parentRun?.runId;
	const depth = (parentRun?.depth ?? 0) + 1;
	const callChain = parentRun ? [...parentRun.callChain] : [callerBotId];
	const counters = getOrCreateRootCounters(rootRunId);
	const pairKey = `${callerBotId}->${input.targetBot.id}`;
	const round = (counters.pairRounds.get(pairKey) ?? 0) + 1;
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
		pairRoundCount: round - 1,
		totalTokens: counters.totalTokens,
		requiredTools: input.requiredTools,
		budget,
	});
	if (guardError) throw new Error(guardError);
	counters.totalRuns += 1;
	counters.pairRounds.set(pairKey, round);
	counters.activeByParent.set(parentSessionId, activeInParent + 1);
	state.activeByParent.set(parentSessionId, activeInParent + 1);
	const background = input.source === "channel" || input.source === "schedule";
	const metadata = buildRunMetadata({
		input,
		parentSessionId,
		callerBotId,
		rootRunId,
		parentRunId,
		callChain,
		depth,
		round,
		parentHasUser: parentRun ? false : input.ctx.hasUI && !background,
		budget,
		effectiveBrief,
	});
	const previousSummary = input.continueRunId
		? readRunRecord(input.continueRunId, getPiBotsPaths().agentDir)?.summary
		: undefined;
	const resumeSessionFile =
		input.resumeSessionFile ?? findSessionFile(input.sessionId, getPiBotsPaths().agentDir);
	return {
		...metadata,
		counters,
		agentDir: getPiBotsPaths().agentDir,
		background,
		effectiveBrief,
		previousSummary,
		...(resumeSessionFile ? { resumeSessionFile } : {}),
	};
}

function findSessionFile(sessionId: string | undefined, agentDir: string): string | undefined {
	if (!sessionId) return undefined;
	return listRunRecords(undefined, agentDir).find((record) => record.sessionId === sessionId)?.sessionFile;
}

export function rollbackDispatchReservation(prepared: PreparedDispatch): void {
	const { runCtx, baseDetails, counters } = prepared;
	const state = getRuntimeState();
	const remaining = Math.max(0, (state.activeByParent.get(runCtx.parentSessionId) ?? 1) - 1);
	state.activeByParent.set(runCtx.parentSessionId, remaining);
	counters.activeByParent.set(runCtx.parentSessionId, remaining);
	counters.totalRuns = Math.max(0, counters.totalRuns - 1);
	const pairKey = `${baseDetails.from}->${runCtx.botId}`;
	counters.pairRounds.set(pairKey, Math.max(0, (counters.pairRounds.get(pairKey) ?? 1) - 1));
}

export async function acquireSlotOrRollback(
	input: DispatchChildInput,
	prepared: PreparedDispatch,
): Promise<Awaited<ReturnType<typeof acquireSlot>>> {
	try {
		const slot = await acquireSlot(input.pi.events, prepared.runCtx.runId, prepared.background);
		if (!slot.granted) throw new Error(slot.reason ?? "No slot available.");
		return slot;
	} catch (error) {
		rollbackDispatchReservation(prepared);
		throw error;
	}
}
