import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS, requestSingle } from "../events.js";
import { getPiBotsPaths } from "../paths.js";
import type { LiveDispatch } from "./dispatch-coordinator.js";
import { listLiveDispatches } from "./dispatch-coordinator.js";
import { getRuntimeState, type RootRunCounters } from "./state.js";

export const DEFAULT_BUDGET_EXTENSION_TOKENS = 2_000_000;

export interface BudgetExtensionResult {
	readonly sessionId: string;
	readonly deltaTokens: number;
	readonly totalExtensionTokens: number;
	readonly updatedRootRunIds: string[];
	readonly updatedPlanIds: string[];
}

export function resolveEffectiveMaxTokens(
	baseMaxTokens: number,
	counters: RootRunCounters,
	sessionId?: string,
): number {
	if (baseMaxTokens <= 0) return 0;
	const state = getRuntimeState();
	const sessionExt = sessionId ? (state.sessionBudgetExtensions.get(sessionId) ?? 0) : 0;
	const counterExt = counters.budgetExtensionTokens ?? 0;
	return baseMaxTokens + Math.max(counterExt, sessionExt);
}

export function notifyBudgetSoftLimit(
	live: LiveDispatch,
	counters: RootRunCounters,
	limitTokens: number,
	planId?: string,
): void {
	const usedTokens = counters.totalTokens;
	const message = `[budget] Root run reached soft token limit (${usedTokens}/${limitTokens}). Finish your current step cleanly and call bot_report; the coordinator/user can extend the budget with /swarm budget +2m.`;
	for (const active of listLiveDispatches()) {
		if (active.record.rootRunId !== live.record.rootRunId || active.record.state !== "running") continue;
		const deliver = active.handle.steer ?? active.handle.followUp;
		void deliver?.(message)?.catch(() => undefined);
	}
	live.pi.events.emit(BOT_EVENTS.budgetSoftLimit, {
		v: 1,
		sessionId: live.record.parentSessionId,
		rootRunId: live.record.rootRunId,
		...((planId ?? counters.planId) ? { planId: planId ?? counters.planId } : {}),
		usedTokens,
		limitTokens,
		suggestedDelta: DEFAULT_BUDGET_EXTENSION_TOKENS,
		action: "extend_or_wrap_up",
	});
}

export function extendRootBudget(
	sessionId: string,
	deltaTokens = DEFAULT_BUDGET_EXTENSION_TOKENS,
	options?: { agentDir?: string; planId?: string },
): BudgetExtensionResult {
	const normalizedSession = sessionId.trim();
	if (!normalizedSession) throw new Error("sessionId is required to extend root budget.");
	if (typeof deltaTokens !== "number" || !Number.isFinite(deltaTokens) || deltaTokens <= 0) {
		throw new Error("deltaTokens must be a positive finite number.");
	}
	const delta = Math.floor(deltaTokens);
	const state = getRuntimeState();
	const nextSessionExt = (state.sessionBudgetExtensions.get(normalizedSession) ?? 0) + delta;
	state.sessionBudgetExtensions.set(normalizedSession, nextSessionExt);
	const updatedRootRunIds: string[] = [];
	const updatedPlanIds = new Set<string>();
	const agentDir = options?.agentDir ?? getPiBotsPaths().agentDir;
	for (const rootRunId of state.rootRunIdsBySession.get(normalizedSession) ?? []) {
		const counters = state.rootCounters.get(rootRunId);
		if (!counters) continue;
		counters.budgetExtensionTokens = Math.max((counters.budgetExtensionTokens ?? 0) + delta, nextSessionExt);
		counters.budgetExhausted = false;
		counters.warnedSoftLimit = false;
		counters.warned80 = false;
		for (const live of listLiveDispatches()) {
			if (live.record.rootRunId === rootRunId) live.budgetExhausted = false;
		}
		updatedRootRunIds.push(rootRunId);
		if (
			counters.planId &&
			state.planBudgetExtend?.({ agentDir, planId: counters.planId, deltaTokens: delta })
		) {
			updatedPlanIds.add(counters.planId);
		}
	}
	const explicitPlanId = options?.planId?.trim();
	if (
		explicitPlanId &&
		!updatedPlanIds.has(explicitPlanId) &&
		state.planBudgetExtend?.({ agentDir, planId: explicitPlanId, deltaTokens: delta })
	) {
		updatedPlanIds.add(explicitPlanId);
	}
	return {
		sessionId: normalizedSession,
		deltaTokens: delta,
		totalExtensionTokens: nextSessionExt,
		updatedRootRunIds,
		updatedPlanIds: [...updatedPlanIds],
	};
}

export async function maybeRequestBudgetExtension(options: {
	pi: ExtensionAPI;
	sessionId: string;
	rootRunId: string;
	planId?: string;
	usedTokens: number;
	limitTokens: number;
	agentDir?: string;
}): Promise<boolean> {
	const reply = await requestSingle<{ approved?: boolean; deltaTokens?: number }>(
		options.pi.events,
		BOT_EVENTS.budgetExtensionRequest,
		{
			sessionId: options.sessionId,
			rootRunId: options.rootRunId,
			...(options.planId ? { planId: options.planId } : {}),
			usedTokens: options.usedTokens,
			limitTokens: options.limitTokens,
			suggestedDelta: DEFAULT_BUDGET_EXTENSION_TOKENS,
		},
	);
	if (!reply.claimed || reply.value?.approved !== true) return false;
	const delta =
		typeof reply.value.deltaTokens === "number" &&
		Number.isFinite(reply.value.deltaTokens) &&
		reply.value.deltaTokens > 0
			? reply.value.deltaTokens
			: DEFAULT_BUDGET_EXTENSION_TOKENS;
	extendRootBudget(options.sessionId, delta, { agentDir: options.agentDir, planId: options.planId });
	return true;
}
