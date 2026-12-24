import { getPiBotsPaths } from "../paths.js";
import type { RunBudget } from "../types.js";
import { DEFAULT_RUN_BUDGET } from "../types.js";
import {
	attachBudgetExtensionListener,
	type BudgetExtensionResult,
	DEFAULT_BUDGET_EXTENSION_TOKENS,
	extendRootBudget,
	MAX_BUDGET_EXTENSION_TOKENS,
	maybeRequestBudgetExtension,
	notifyBudgetSoftLimit,
	resolveEffectiveMaxTokens,
} from "./budget-soft-limit.js";
import type { LiveDispatch } from "./dispatch-coordinator.js";
import { listLiveDispatches } from "./dispatch-coordinator.js";
import { getRuntimeState, type RootRunCounters } from "./state.js";

export {
	attachBudgetExtensionListener,
	type BudgetExtensionResult,
	DEFAULT_BUDGET_EXTENSION_TOKENS,
	extendRootBudget,
	MAX_BUDGET_EXTENSION_TOKENS,
	maybeRequestBudgetExtension,
	notifyBudgetSoftLimit,
	resolveEffectiveMaxTokens,
};

const DEFAULT_STALL_WARN_THRESHOLD = 5;
export const DEFAULT_STALL_ABORT_THRESHOLD = 7;
export const DEFAULT_MAX_TURNS = 32;
const MAX_ERROR_SIG_CHARS = 160;
const BUDGET_WARN_RATIO = 0.85;

export interface TokenUsageLike {
	totalTokens?: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

function finiteNonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function parseEnvMaxTokens(raw = process.env.DRONE_SWARM_MAX_TOKENS): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/u.test(trimmed)) return undefined;
	const parsed = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function resolveEffectiveRunBudget(
	inputBudget?: Partial<RunBudget>,
	parentBudget?: RunBudget,
): RunBudget {
	const base = parentBudget ?? DEFAULT_RUN_BUDGET;
	const envMaxTokens = parseEnvMaxTokens();
	const defaultMaxTokens =
		parentBudget === undefined && envMaxTokens !== undefined ? envMaxTokens : base.maxTokens;
	const pickPositive = (candidate: number | undefined, fallback: number): number => {
		const picked =
			typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0
				? candidate
				: fallback;
		return parentBudget ? Math.min(picked, fallback) : picked;
	};
	const pickMaxTokens = (candidate: number | undefined, fallback: number): number => {
		const valid = typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0;
		if (!valid) return fallback;
		if (!parentBudget) return candidate;
		if (parentBudget.maxTokens === 0) return candidate;
		return candidate > 0 ? Math.min(candidate, parentBudget.maxTokens) : parentBudget.maxTokens;
	};
	const pickOptionalTightened = (
		candidate: number | undefined,
		parentVal: number | undefined,
		defaultLimit: number,
	): number | undefined => {
		const validCand =
			typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0
				? Math.min(candidate, defaultLimit)
				: undefined;
		const validParent =
			typeof parentVal === "number" && Number.isSafeInteger(parentVal) && parentVal > 0
				? Math.min(parentVal, defaultLimit)
				: undefined;
		if (validCand !== undefined && validParent !== undefined) return Math.min(validCand, validParent);
		return validCand ?? validParent;
	};
	const maxTurns = pickOptionalTightened(inputBudget?.maxTurns, parentBudget?.maxTurns, DEFAULT_MAX_TURNS);
	const maxStall = pickOptionalTightened(
		inputBudget?.maxStall,
		parentBudget?.maxStall,
		DEFAULT_STALL_ABORT_THRESHOLD,
	);
	return {
		maxDepth: pickPositive(inputBudget?.maxDepth, base.maxDepth),
		maxTotalRuns: pickPositive(inputBudget?.maxTotalRuns, base.maxTotalRuns),
		maxParallelPerParent: pickPositive(inputBudget?.maxParallelPerParent, base.maxParallelPerParent),
		maxPairRounds: pickPositive(inputBudget?.maxPairRounds, base.maxPairRounds),
		maxTokens: pickMaxTokens(inputBudget?.maxTokens, defaultMaxTokens),
		...(maxTurns !== undefined ? { maxTurns } : {}),
		...(maxStall !== undefined ? { maxStall } : {}),
	};
}

/**
 * Effective billable tokens exclude prompt-cache reads (`cacheRead`).
 * Falls back to `totalTokens` only when `input`, `output`, and `cacheWrite` are all missing/non-finite.
 */
export function computeEffectiveTokens(usage: TokenUsageLike | undefined): number {
	if (!usage) return 0;
	const input = finiteNonNegative(usage.input);
	const output = finiteNonNegative(usage.output);
	const cacheWrite = finiteNonNegative(usage.cacheWrite);
	if (input !== undefined || output !== undefined || cacheWrite !== undefined) {
		return (input ?? 0) + (output ?? 0) + (cacheWrite ?? 0);
	}
	return finiteNonNegative(usage.totalTokens) ?? 0;
}

export function extractRawTokens(usage: TokenUsageLike | undefined): number {
	if (!usage) return 0;
	const total = finiteNonNegative(usage.totalTokens);
	if (total !== undefined) return total;
	return (
		(finiteNonNegative(usage.input) ?? 0) +
		(finiteNonNegative(usage.output) ?? 0) +
		(finiteNonNegative(usage.cacheRead) ?? 0) +
		(finiteNonNegative(usage.cacheWrite) ?? 0)
	);
}

export function sanitizeTokenMetric(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function extractCacheReadTokens(usage: TokenUsageLike | undefined): number {
	return finiteNonNegative(usage?.cacheRead) ?? 0;
}

export function accountAssistantUsage(options: {
	usage: TokenUsageLike | undefined;
	live: LiveDispatch;
	counters: RootRunCounters;
	maxTokens: number;
	cwd: string;
	planId?: string;
	alreadyExhausted: boolean;
}): { changed: boolean; exhausted: boolean } {
	const { usage, live, counters, maxTokens, cwd, planId } = options;
	const rawTokens = extractRawTokens(usage);
	const cacheRead = extractCacheReadTokens(usage);
	const effectiveTokens = computeEffectiveTokens(usage);
	if (rawTokens <= 0 && cacheRead <= 0 && effectiveTokens <= 0) {
		return { changed: false, exhausted: options.alreadyExhausted };
	}
	if (effectiveTokens > 0) counters.totalTokens += effectiveTokens;
	live.record = {
		...live.record,
		tokenUsage: sanitizeTokenMetric(live.record.tokenUsage) + rawTokens,
		effectiveTokenUsage: sanitizeTokenMetric(live.record.effectiveTokenUsage) + effectiveTokens,
		cacheReadTokens: sanitizeTokenMetric(live.record.cacheReadTokens) + cacheRead,
	};
	if (effectiveTokens > 0) {
		syncPlanBudgetUsed({
			agentDir: live.agentDir,
			cwd,
			planId,
			rootRunId: live.record.rootRunId,
			usedTokens: counters.totalTokens,
			counters,
		});
	}
	const effectiveLimit = resolveEffectiveMaxTokens(maxTokens, counters, live.record.parentSessionId);
	if (shouldWarnBudget80(counters, effectiveLimit)) {
		counters.warned80 = true;
		notifyBudgetWarning80(live.record.rootRunId, counters.totalTokens, effectiveLimit);
	}
	if (!options.alreadyExhausted && isBudgetExceeded(counters.totalTokens, effectiveLimit)) {
		counters.budgetExhausted = true;
		if (!counters.warnedSoftLimit) {
			counters.warnedSoftLimit = true;
			notifyBudgetSoftLimit(live, counters, effectiveLimit, planId);
		}
		return { changed: true, exhausted: true };
	}
	return { changed: true, exhausted: options.alreadyExhausted };
}

export function syncPlanBudgetUsed(options: {
	agentDir: string;
	cwd: string;
	planId?: string;
	rootRunId?: string;
	usedTokens: number;
	reset?: boolean;
	counters: RootRunCounters;
}): void {
	getRuntimeState().budgetSync?.(options);
}

export function notifyBudgetWarning80(rootRunId: string, usedTokens: number, maxTokens: number): void {
	const pct = Math.round((usedTokens / maxTokens) * 100);
	const message = `[budget] Root run effective token usage reached ${usedTokens}/${maxTokens} (${pct}%). Please wrap up soon, prioritize essential checks, and call bot_report with your findings.`;
	for (const live of listLiveDispatches()) {
		if (live.record.rootRunId !== rootRunId || live.record.state !== "running") continue;
		const deliver = live.handle.steer ?? live.handle.followUp;
		void deliver?.(message)?.catch(() => undefined);
	}
}

export function shouldWarnBudget80(counters: RootRunCounters, maxTokens: number): boolean {
	if (maxTokens <= 0 || counters.warned80) return false;
	return counters.totalTokens >= maxTokens * BUDGET_WARN_RATIO && counters.totalTokens < maxTokens;
}

export function isBudgetExceeded(totalTokens: number, maxTokens: number): boolean {
	return maxTokens > 0 && totalTokens >= maxTokens;
}

export function trackSessionRootRun(sessionId: string, rootRunId: string): void {
	const map = getRuntimeState().rootRunIdsBySession;
	const existing = map.get(sessionId);
	if (existing) existing.add(rootRunId);
	else map.set(sessionId, new Set([rootRunId]));
}

export function isInternalSubagentPrompt(prompt: string | undefined): boolean {
	return typeof prompt === "string" && prompt.trimStart().startsWith("[subagent ");
}

export function refreshRootBudgetForSession(sessionId: string, cwd: string, agentDir?: string): boolean {
	const state = getRuntimeState();
	if (state.runContexts.has(sessionId) || state.sessionIdentities.get(sessionId)?.isChild) return false;
	const rootIds = state.rootRunIdsBySession.get(sessionId);
	if (!rootIds || rootIds.size === 0) return false;
	let refreshed = false;
	for (const rootRunId of rootIds) {
		const counters = state.rootCounters.get(rootRunId);
		if (!counters) continue;
		const hadUsage =
			counters.totalTokens > 0 ||
			counters.totalRuns > 0 ||
			counters.pairRounds.size > 0 ||
			counters.warned80 ||
			counters.warnedSoftLimit ||
			counters.budgetExhausted;
		if (!hadUsage) continue;
		counters.lifetimeTokens = (counters.lifetimeTokens ?? 0) + counters.totalTokens;
		counters.lifetimeRuns = (counters.lifetimeRuns ?? 0) + counters.totalRuns;
		counters.totalTokens = 0;
		counters.totalRuns = 0;
		counters.pairRounds.clear();
		counters.warned80 = false;
		counters.warnedSoftLimit = false;
		counters.budgetExhausted = false;
		for (const live of listLiveDispatches()) {
			if (live.record.rootRunId === rootRunId) live.budgetExhausted = false;
		}
		if (counters.planId) {
			syncPlanBudgetUsed({
				agentDir: agentDir ?? getPiBotsPaths().agentDir,
				cwd,
				planId: counters.planId,
				rootRunId,
				usedTokens: 0,
				reset: true,
				counters,
			});
		}
		refreshed = true;
	}
	return refreshed;
}

function extractErrorSignature(result: unknown): string {
	if (typeof result === "string") return result.replaceAll(/\s+/gu, " ").trim().slice(0, MAX_ERROR_SIG_CHARS);
	if (!result || typeof result !== "object") return "";
	const rec = result as { content?: unknown; message?: unknown; error?: unknown };
	if (Array.isArray(rec.content)) {
		const text = rec.content
			.flatMap((part) => {
				const p = part as { type?: unknown; text?: unknown } | undefined;
				return p?.type === "text" && typeof p.text === "string" ? [p.text] : [];
			})
			.join(" ")
			.replaceAll(/\s+/gu, " ")
			.trim();
		if (text) return text.slice(0, MAX_ERROR_SIG_CHARS);
	}
	const fallback =
		typeof rec.message === "string" ? rec.message : typeof rec.error === "string" ? rec.error : "";
	return fallback.replaceAll(/\s+/gu, " ").trim().slice(0, MAX_ERROR_SIG_CHARS);
}

/**
 * Guards against repeated identical tool failures / thrash loops without interrupting
 * normal multi-turn reading, writing, or research.
 */
export function createStallGuard(
	live: LiveDispatch,
	options?: { warnThreshold?: number; abortThreshold?: number },
): (raw: unknown) => void {
	const warnThreshold = options?.warnThreshold ?? DEFAULT_STALL_WARN_THRESHOLD;
	const abortThreshold = options?.abortThreshold ?? DEFAULT_STALL_ABORT_THRESHOLD;
	let lastToolName = "";
	let lastErrorSig = "";
	let sameToolErrors = 0;
	let sameErrorSigErrors = 0;
	let warned = false;
	let aborted = false;

	return (raw: unknown) => {
		if (!raw || typeof raw !== "object" || aborted) return;
		const event = raw as { type?: string; toolName?: string; isError?: boolean; result?: unknown };
		if (event.type !== "tool_execution_end") return;
		if (event.isError !== true) {
			sameToolErrors = 0;
			sameErrorSigErrors = 0;
			lastToolName = "";
			lastErrorSig = "";
			warned = false;
			return;
		}
		const toolName =
			typeof event.toolName === "string" && event.toolName.trim() ? event.toolName.trim() : "unknown";
		const errSig = extractErrorSignature(event.result);
		sameToolErrors = toolName === lastToolName ? sameToolErrors + 1 : 1;
		sameErrorSigErrors = errSig && errSig === lastErrorSig ? sameErrorSigErrors + 1 : errSig ? 1 : 0;
		lastToolName = toolName;
		lastErrorSig = errSig;
		const streak = Math.max(sameToolErrors, sameErrorSigErrors);
		if (streak >= warnThreshold && !warned) {
			warned = true;
			const deliver = live.handle.steer ?? live.handle.followUp;
			const reminder = `[stall-guard] Detected ${streak} consecutive failures on "${toolName}". Stop repeating the same failing call; inspect the exact error, switch strategy, or call bot_report with outcome=failed/blocked.`;
			void deliver?.(reminder)?.catch(() => undefined);
		}
		if (streak >= abortThreshold) {
			aborted = true;
			live.stallAborted = true;
			live.stallReason = `检测到连续重复失败/空跑浪费，已中止（${toolName} 连续失败 ${streak} 次）`;
			void live.handle.abort?.()?.catch(() => undefined);
		}
	};
}
