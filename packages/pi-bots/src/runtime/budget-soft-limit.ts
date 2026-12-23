import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { isValidSwarmPlanId } from "../commands/swarm-prompt.js";
import { botCapabilities } from "../definition.js";
import {
	BOT_EVENTS,
	type BudgetExtensionEventAck,
	type BudgetExtensionResult,
	type EventBusLike,
	requestSingle,
} from "../events.js";
import { getPiBotsPaths } from "../paths.js";
import { listRunRecords } from "../store/runs.js";
import type { LiveDispatch } from "./dispatch-coordinator.js";
import { listLiveDispatches } from "./dispatch-coordinator.js";
import { getOrCreateRootCounters, getRuntimeState, type RootRunCounters } from "./state.js";

export type { BudgetExtensionResult };
export const DEFAULT_BUDGET_EXTENSION_TOKENS = 2_000_000;
export const MAX_BUDGET_EXTENSION_TOKENS = 20_000_000;

interface BudgetExtensionTaint {
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
}

function hasNonEmptyTaintSources(sources: readonly unknown[] | undefined): boolean {
	return Boolean(
		sources?.some((source) => (typeof source === "string" ? source.trim().length > 0 : source != null)),
	);
}

function getBudgetExtensionBlockReason(sessionId: string, taint?: BudgetExtensionTaint): string | undefined {
	const state = getRuntimeState();
	if (state.runContexts.has(sessionId) || state.sessionIdentities.get(sessionId)?.isChild) {
		return "Blocked: child/subagent session cannot extend root budget.";
	}
	if (taint?.tainted !== undefined && typeof taint.tainted !== "boolean") {
		return "Blocked: tainted must be a boolean.";
	}
	if (taint?.taintSources !== undefined && !Array.isArray(taint.taintSources)) {
		return "Blocked: taintSources must be an array of strings.";
	}
	if (taint?.tainted === true || hasNonEmptyTaintSources(taint?.taintSources)) {
		return "Blocked: tainted session cannot extend root budget.";
	}
	const identity = state.sessionIdentities.get(sessionId);
	if (identity) {
		const caps = botCapabilities(identity.botId, identity.bot);
		if (!caps.exec || !caps.egress) {
			return `Blocked: read-only session "${identity.botId}" cannot extend root budget.`;
		}
	}
	return undefined;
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

function validateOptionalBudgetPlanId(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	if (!isValidSwarmPlanId(trimmed)) {
		throw new Error(`Invalid planId "${trimmed}" for root budget extension.`);
	}
	return trimmed;
}

function resolveTargetRootRunIds(
	sessionId: string,
	explicitRootRunId: string | undefined,
	agentDir?: string,
): string[] {
	const state = getRuntimeState();
	const tracked = state.rootRunIdsBySession.get(sessionId);
	if (!explicitRootRunId) return tracked ? [...tracked] : [];
	if (tracked?.has(explicitRootRunId)) return [explicitRootRunId];
	if (state.rootCounters.has(explicitRootRunId)) {
		throw new Error("Blocked: rootRunId does not belong to the specified sessionId.");
	}
	const persisted = listRunRecords({ rootRunId: explicitRootRunId }, agentDir);
	const rootRecords = persisted.filter(
		(record) => !record.parentRunId && (record.depth === undefined || record.depth <= 1),
	);
	if (rootRecords.length === 0 || rootRecords.some((record) => record.parentSessionId !== sessionId)) {
		throw new Error("Blocked: rootRunId does not belong to the specified sessionId.");
	}
	const existing = state.rootRunIdsBySession.get(sessionId);
	if (existing) existing.add(explicitRootRunId);
	else state.rootRunIdsBySession.set(sessionId, new Set([explicitRootRunId]));
	getOrCreateRootCounters(explicitRootRunId);
	return [explicitRootRunId];
}

export function extendRootBudget(
	sessionId: string,
	deltaTokens = DEFAULT_BUDGET_EXTENSION_TOKENS,
	options?: {
		agentDir?: string;
		planId?: string;
		rootRunId?: string;
		tainted?: boolean;
		taintSources?: readonly string[];
	},
): BudgetExtensionResult {
	const normalizedSession = sessionId.trim();
	if (!normalizedSession) throw new Error("sessionId is required to extend root budget.");
	const blocked = getBudgetExtensionBlockReason(normalizedSession, options);
	if (blocked) throw new Error(blocked);
	if (
		typeof deltaTokens !== "number" ||
		!Number.isSafeInteger(deltaTokens) ||
		deltaTokens < 1 ||
		deltaTokens > MAX_BUDGET_EXTENSION_TOKENS
	) {
		throw new Error(`deltaTokens must be a positive integer <= ${MAX_BUDGET_EXTENSION_TOKENS}.`);
	}
	const explicitPlanId = validateOptionalBudgetPlanId(options?.planId);
	const explicitRootRunId = options?.rootRunId?.trim() || undefined;
	const agentDir = options?.agentDir ?? getPiBotsPaths().agentDir;
	const targetRootRunIds = resolveTargetRootRunIds(normalizedSession, explicitRootRunId, agentDir);
	const delta = deltaTokens;
	const state = getRuntimeState();
	const nextSessionExt = (state.sessionBudgetExtensions.get(normalizedSession) ?? 0) + delta;
	if (!Number.isSafeInteger(nextSessionExt)) {
		throw new Error("Cumulative root budget extension exceeded safe integer limit.");
	}
	state.sessionBudgetExtensions.set(normalizedSession, nextSessionExt);
	const updatedRootRunIds: string[] = [];
	const updatedPlanIds = new Set<string>();
	for (const rootRunId of targetRootRunIds) {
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

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`${key} must be a string.`);
	return value.trim() || undefined;
}

function parseBudgetExtensionEvent(record: Record<string, unknown>) {
	const sessionId = optionalStringField(record, "sessionId");
	if (!sessionId) throw new Error("sessionId is required to extend root budget.");
	const rawDelta = record.deltaTokens;
	const deltaTokens = rawDelta === undefined ? DEFAULT_BUDGET_EXTENSION_TOKENS : rawDelta;
	if (typeof deltaTokens !== "number") {
		throw new Error(`deltaTokens must be a positive integer <= ${MAX_BUDGET_EXTENSION_TOKENS}.`);
	}
	const rawTainted = record.tainted;
	if (rawTainted !== undefined && typeof rawTainted !== "boolean") {
		throw new Error("tainted must be a boolean.");
	}
	const taintSources = record.taintSources;
	if (
		taintSources !== undefined &&
		(!Array.isArray(taintSources) || taintSources.some((source) => typeof source !== "string"))
	) {
		throw new Error("taintSources must be an array of strings.");
	}
	return {
		sessionId,
		deltaTokens,
		planId: optionalStringField(record, "planId"),
		rootRunId: optionalStringField(record, "rootRunId"),
		agentDir: optionalStringField(record, "agentDir"),
		tainted: rawTainted,
		taintSources: taintSources as string[] | undefined,
	};
}

/**
 * Subscribe once per event bus to host-approved `pi-bots:budget.extension/v1` push events.
 * Request-reply queries from `maybeRequestBudgetExtension` omit `approved: true` and pass through untouched.
 */
export function attachBudgetExtensionListener(events: EventBusLike, defaultAgentDir?: string): () => void {
	const state = getRuntimeState();
	if (state.budgetExtensionAttached.has(events)) return () => undefined;
	state.budgetExtensionAttached.add(events);
	const unsub = events.on(BOT_EVENTS.budgetExtensionRequest, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const record = raw as Record<string, unknown>;
		if (record.v !== 1 || record.approved !== true) return;
		const reply =
			typeof record.reply === "function"
				? (record.reply as (ack: BudgetExtensionEventAck) => void)
				: undefined;
		try {
			const parsed = parseBudgetExtensionEvent(record);
			const result = extendRootBudget(parsed.sessionId, parsed.deltaTokens, {
				agentDir: parsed.agentDir ?? defaultAgentDir,
				planId: parsed.planId,
				rootRunId: parsed.rootRunId,
				tainted: parsed.tainted,
				taintSources: parsed.taintSources,
			});
			reply?.({ ok: true, result });
		} catch (error) {
			reply?.({ ok: false, error: errorMessage(error) });
		}
	});
	return () => {
		state.budgetExtensionAttached.delete(events);
		unsub();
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
	tainted?: boolean;
	taintSources?: readonly string[];
}): Promise<boolean> {
	const normalizedSession = options.sessionId.trim();
	if (!normalizedSession || getBudgetExtensionBlockReason(normalizedSession, options)) return false;
	const reply = await requestSingle<{ approved?: boolean; deltaTokens?: number }>(
		options.pi.events,
		BOT_EVENTS.budgetExtensionRequest,
		{
			sessionId: normalizedSession,
			rootRunId: options.rootRunId,
			...(options.planId ? { planId: options.planId } : {}),
			usedTokens: options.usedTokens,
			limitTokens: options.limitTokens,
			suggestedDelta: DEFAULT_BUDGET_EXTENSION_TOKENS,
		},
	);
	if (!reply.claimed || reply.value?.approved !== true) return false;
	const rawDelta = reply.value.deltaTokens;
	const floored = typeof rawDelta === "number" && Number.isFinite(rawDelta) ? Math.floor(rawDelta) : 0;
	const delta =
		floored >= 1 ? Math.min(floored, MAX_BUDGET_EXTENSION_TOKENS) : DEFAULT_BUDGET_EXTENSION_TOKENS;
	extendRootBudget(normalizedSession, delta, {
		agentDir: options.agentDir,
		planId: options.planId,
		rootRunId: options.rootRunId,
		tainted: options.tainted,
		taintSources: options.taintSources,
	});
	return true;
}
