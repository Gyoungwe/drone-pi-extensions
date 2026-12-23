import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { readRunRecord, upsertRunRecord } from "../store/runs.js";
import type { SubagentUpdateDetails } from "../types.js";
import { mergeTaint } from "../types-envelope.js";
import {
	accountAssistantUsage,
	computeEffectiveTokens,
	createStallGuard,
	extractCacheReadTokens,
	sanitizeTokenMetric,
	syncPlanBudgetUsed,
	type TokenUsageLike,
} from "./budget-guard.js";
import { type ChildActivitySnapshot, observeChildSessionActivity } from "./child-activity.js";
import {
	buildChildPrompt,
	type ChildSessionHandle,
	cleanupChildDispatch,
	forwardChildUsageToParent,
	registerChildContext,
	spawnChildSession,
} from "./child-session.js";
import { saveSystemReceipt } from "./completion-gate.js";
import {
	type DispatchInput as DispatchChildInput,
	prepareOwnedWithBudgetExtension,
} from "./dispatch-access.js";
import {
	type LiveDispatch,
	rebindDispatchSession,
	recordDispatchActivity,
	registerLiveDispatch,
	transitionDispatch,
	unregisterLiveDispatch,
} from "./dispatch-coordinator.js";
import {
	acquireSlotOrRollback,
	type PreparedDispatch,
	rollbackDispatchReservation,
} from "./dispatch-plan.js";
import { getRuntimeState, rekeyChildRuntimeContext } from "./state.js";

export type { ChildSessionHandle } from "./child-session.js";
export type { DispatchChildInput, DispatchChildOutcome };

import {
	buildOutcome,
	createAttemptRunner,
	type DispatchChildOutcome,
	outcomeDetails,
} from "./dispatch-attempt.js";

export interface ChildDispatchController {
	live: LiveDispatch;
	baseDetails: SubagentUpdateDetails;
	settled: Promise<DispatchChildOutcome>;
}

function updateUsage(live: LiveDispatch, prepared: PreparedDispatch) {
	const current = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
	const tokenUsage = Math.max(
		sanitizeTokenMetric(current.tokenUsage),
		sanitizeTokenMetric(live.handle.getTokenUsage?.()),
	);
	const usageRec = live.handle.getUsageRecord?.();
	const effectiveFromRec = usageRec ? computeEffectiveTokens(usageRec.usage) : undefined;
	const priorEffective = Math.max(
		sanitizeTokenMetric(current.effectiveTokenUsage),
		sanitizeTokenMetric(live.record.effectiveTokenUsage),
	);
	const effectiveTokenUsage =
		effectiveFromRec !== undefined ? Math.max(priorEffective, effectiveFromRec) : current.effectiveTokenUsage;
	const cacheReadTokens = usageRec
		? Math.max(sanitizeTokenMetric(current.cacheReadTokens), extractCacheReadTokens(usageRec.usage))
		: current.cacheReadTokens;
	if (effectiveTokenUsage !== undefined) {
		const delta = effectiveTokenUsage - priorEffective;
		if (delta > 0) {
			prepared.counters.totalTokens += delta;
			syncPlanBudgetUsed({
				agentDir: live.agentDir,
				cwd: prepared.runCtx.cwd,
				planId: prepared.runCtx.planId,
				rootRunId: prepared.runCtx.rootRunId,
				usedTokens: prepared.counters.totalTokens,
				counters: prepared.counters,
			});
		}
	}
	live.record = {
		...current,
		tokenUsage,
		...(effectiveTokenUsage !== undefined ? { effectiveTokenUsage } : {}),
		...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
	};
	upsertRunRecord(live.record, live.agentDir);
	forwardChildUsageToParent(live.pi, live.handle, live.record.to);
}

function safeArgsString(args: unknown): string {
	try {
		return JSON.stringify(args ?? {});
	} catch {
		return "";
	}
}

function observeBudget(live: LiveDispatch, prepared: PreparedDispatch) {
	return (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const event = raw as {
			type?: string;
			toolName?: string;
			args?: unknown;
			message?: { role?: string; usage?: TokenUsageLike };
		};
		if (event.type === "tool_execution_start" && event.toolName) {
			const name = event.toolName;
			const external =
				/web|fetch|literature|pdf|mcp|download/i.test(name) ||
				/\.pdf|downloads\//i.test(safeArgsString(event.args)) ||
				live.pi.getAllTools().some((tool) => tool.name === name && tool.annotations?.openWorldHint === true);
			if (!external) return;
			const taint = mergeTaint(live.record, { tainted: true, taintSources: [name] });
			Object.assign(prepared.runCtx, taint);
			const child = getRuntimeState().runContexts.get(live.record.sessionId);
			if (child) Object.assign(child, taint);
			live.record = { ...live.record, ...taint };
			upsertRunRecord(live.record, live.agentDir);
			return;
		}
		if (event.type !== "message_end" || event.message?.role !== "assistant") return;
		const accounted = accountAssistantUsage({
			usage: event.message.usage,
			live,
			counters: prepared.counters,
			maxTokens: prepared.runCtx.budget.maxTokens,
			cwd: prepared.runCtx.cwd,
			planId: prepared.runCtx.planId,
			alreadyExhausted: Boolean(live.budgetExhausted),
		});
		if (!accounted.changed) return;
		upsertRunRecord(live.record, live.agentDir);
	};
}

function createLiveDispatch(input: DispatchChildInput, prepared: PreparedDispatch) {
	const placeholder: ChildSessionHandle = {
		sessionId: prepared.runRecord.sessionId,
		prompt: async () => undefined,
	};
	const live: LiveDispatch = {
		pi: input.pi,
		record: prepared.runRecord,
		handle: placeholder,
		agentDir: prepared.agentDir,
		stallAfterMs: input.stallAfterMs ?? 600_000,
		cancelRequested: false,
		resume: async (_text: string) => undefined,
		stop: async () => undefined,
	};
	return { live, placeholder };
}

async function prepareChildSession(
	input: DispatchChildInput,
	prepared: PreparedDispatch,
	live: LiveDispatch,
	onActivity: (snapshot: ChildActivitySnapshot) => void,
): Promise<ReturnType<typeof observeChildSessionActivity>> {
	const { runCtx, runRecord, baseDetails, agentDir } = prepared;
	upsertRunRecord(runRecord, agentDir);
	input.onUpdate?.(baseDetails, `Dispatched ${input.targetBot.name} (${runCtx.runId})`);
	registerChildContext(input.pi, input.ctx, input.targetBot, runCtx);
	const handle = await spawnChildSession({
		pi: input.pi,
		ctx: input.ctx,
		runCtx,
		promptSegments: [input.targetBot.prompt],
		continueRunId: input.continueRunId,
		resumeSessionFile: prepared.resumeSessionFile,
		agentDir,
	});
	live.handle = handle;
	rekeyChildRuntimeContext(runCtx.sessionId, handle.sessionId, runCtx);
	rebindDispatchSession(live, handle.sessionId, handle.sessionFile);
	registerLiveDispatch(live);
	await transitionDispatch(live, "running", {
		sessionId: handle.sessionId,
		sessionFile: handle.sessionFile,
		lastActivityAt: new Date().toISOString(),
	});
	return observeChildSessionActivity({
		session: {
			subscribe: (listener) => {
				const account = observeBudget(live, prepared);
				const stall = createStallGuard(live);
				return (
					handle.subscribe?.((event) => {
						account(event);
						stall(event);
						listener(event);
					}) ?? (() => undefined)
				);
			},
		},
		baseDetails: outcomeDetails(live.record, baseDetails),
		onUpdate: (details, text) => input.onUpdate?.({ ...details, revision: live.record.revision }, text),
		onActivity,
	});
}

function createFinisher(
	live: LiveDispatch,
	prepared: PreparedDispatch,
	activity: () => ReturnType<typeof observeChildSessionActivity> | undefined,
	slot: Awaited<ReturnType<typeof acquireSlotOrRollback>>,
): () => Promise<void> {
	let cleaned = false;
	return async () => {
		if (cleaned) return;
		cleaned = true;
		activity()?.flush();
		activity()?.unsubscribe();
		updateUsage(live, prepared);
		unregisterLiveDispatch(prepared.runCtx.runId);
		await cleanupChildDispatch(
			live.handle,
			prepared.runCtx,
			live.record.sessionId,
			prepared.counters,
			slot.release,
		);
	};
}

async function cleanupLaunchFailure(
	input: DispatchChildInput,
	prepared: PreparedDispatch,
	live: LiveDispatch,
	placeholder: ChildSessionHandle,
	activity: ReturnType<typeof observeChildSessionActivity> | undefined,
	slot: Awaited<ReturnType<typeof acquireSlotOrRollback>>,
	error: unknown,
): Promise<void> {
	const message = errorMessage(error);
	if (live.handle !== placeholder) {
		try {
			if (live.record.state === "running") {
				await saveSystemReceipt(live, {
					outcome: input.signal?.aborted ? "cancelled" : "failed",
					summary: message,
					errorType: error instanceof Error ? error.name : "Error",
					lastOutput: live.handle.getLastAssistantText?.(),
				});
			}
		} finally {
			try {
				activity?.unsubscribe();
			} finally {
				unregisterLiveDispatch(prepared.runCtx.runId);
				await cleanupChildDispatch(
					live.handle,
					prepared.runCtx,
					live.handle.sessionId,
					prepared.counters,
					slot.release,
				);
			}
		}
		return;
	}
	try {
		upsertRunRecord(prepared.runRecord, prepared.agentDir);
		registerLiveDispatch(live);
		await transitionDispatch(live, "running");
		await saveSystemReceipt(live, {
			outcome: input.signal?.aborted ? "cancelled" : "failed",
			summary: message,
			errorType: error instanceof Error ? error.name : "Error",
		});
	} finally {
		unregisterLiveDispatch(prepared.runCtx.runId);
		rollbackDispatchReservation(prepared);
		await slot.release();
	}
}

export async function launchChildBot(input: DispatchChildInput): Promise<ChildDispatchController> {
	const prepared = await prepareOwnedWithBudgetExtension(input);
	const slot = await acquireSlotOrRollback(input, prepared);
	const { live, placeholder } = createLiveDispatch(input, prepared);
	let activity: ReturnType<typeof observeChildSessionActivity> | undefined;
	let resolveSettled: (outcome: DispatchChildOutcome) => void = () => undefined;
	const settled = new Promise<DispatchChildOutcome>((resolve) => {
		resolveSettled = resolve;
	});
	const finish = createFinisher(live, prepared, () => activity, slot);
	try {
		if (input.signal?.aborted) throw new Error("Subagent dispatch aborted before spawn.");
		activity = await prepareChildSession(input, prepared, live, (snapshot) => {
			void recordDispatchActivity(live, {
				lastActivityAt: new Date().toISOString(),
				activeToolCall: snapshot.activeToolCall,
				stepCount: snapshot.stepCount,
			});
		});
		if (input.signal?.aborted) {
			await live.handle.abort?.();
			throw new Error("Subagent dispatch aborted during child session spawn.");
		}
		input.onSessionBound?.(live.record.sessionId);
		const runAttempt = createAttemptRunner({ input, prepared, live, finish, resolveSettled });
		live.resume = async (text) => () => void runAttempt(text);
		live.stop = async () => {
			live.cancelRequested = true;
			try {
				const current = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
				live.record = current;
				if (current.state !== "finished" && current.state !== "cancelled") {
					try {
						await saveSystemReceipt(live, {
							outcome: "cancelled",
							summary: "Child run was explicitly cancelled.",
						});
					} catch (error) {
						const latest = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
						live.record = latest;
						if (latest.state !== "finished" && latest.state !== "cancelled") throw error;
					}
				}
			} finally {
				try {
					await live.handle.abort?.();
				} finally {
					await finish();
					resolveSettled(buildOutcome(live.record, prepared.baseDetails, live.handle, prepared.agentDir));
				}
			}
		};
		void runAttempt(
			buildChildPrompt({
				bot: input.targetBot,
				task: input.task,
				brief: prepared.effectiveBrief,
				playbook: input.playbook,
				reviewFiles: input.reviewFiles,
				previousSummary: prepared.previousSummary,
				source: input.source,
			}),
		);
		return { live, baseDetails: prepared.baseDetails, settled };
	} catch (error) {
		await cleanupLaunchFailure(input, prepared, live, placeholder, activity, slot, error);
		throw error;
	}
}

function boundedWait(input: DispatchChildInput): number {
	if (input.waitMode === "async" || input.waitMs === 0) return 0;
	return Math.min(120_000, Math.max(0, input.waitMs ?? 90_000));
}

export type DispatchRunInput = DispatchChildInput & {
	onSettled?: (outcome: DispatchChildOutcome) => void;
};

export async function dispatchChildBot(input: DispatchRunInput): Promise<DispatchChildOutcome> {
	const controller = await launchChildBot(input);
	const waitMs = boundedWait(input);
	const attachSettled = () => {
		if (!input.onSettled) return;
		const cb = input.onSettled;
		void controller.settled
			.then((outcome) => cb(outcome))
			.catch((error) => console.warn(`[pi-bots] onSettled callback failed: ${errorMessage(error)}`));
	};
	if (waitMs === 0) {
		const outcome = buildOutcome(
			controller.live.record,
			controller.baseDetails,
			controller.live.handle,
			controller.live.agentDir,
		);
		if (outcome.state === "running") attachSettled();
		return outcome;
	}
	let timeout: ReturnType<typeof setTimeout> | number | undefined;
	const timeoutResult = new Promise<undefined>((resolve) => {
		timeout = setTimeout(resolve, waitMs);
	});
	const settled = await Promise.race([controller.settled, timeoutResult]);
	if (timeout) clearTimeout(timeout);
	if (settled) return settled;
	const run = readRunRecord(controller.live.record.runId, controller.live.agentDir) ?? controller.live.record;
	controller.live.record = run;
	const outcome = buildOutcome(run, controller.baseDetails, controller.live.handle, controller.live.agentDir);
	if (outcome.state === "running") attachSettled();
	return outcome;
}
