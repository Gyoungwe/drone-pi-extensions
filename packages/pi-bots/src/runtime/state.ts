import type { ExtensionUIContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { listRunRecords } from "../store/runs.js";
import type { BotDefinition, RunContext } from "../types.js";

export interface SessionIdentityState {
	botId: string;
	bot?: BotDefinition;
	isChild: boolean;
	tainted?: boolean;
	taintSources?: readonly string[];
}

export interface RootRunCounters {
	totalRuns: number;
	activeByParent: Map<string, number>;
	pairRounds: Map<string, number>;
	totalTokens: number;
	lifetimeTokens?: number;
	lifetimeRuns?: number;
	budgetExtensionTokens?: number;
	warned80?: boolean;
	warnedSoftLimit?: boolean;
	budgetExhausted?: boolean;
	planId?: string;
	rootRunId?: string;
}

export interface ParentBridge {
	planTool?: ToolDefinition;
	parentSessionId: string;
	hasUI: boolean;
	ui?: ExtensionUIContext;
	sendSteer: (text: string) => void;
}

/** A member-finish ledger write that failed; replayed by the next scheduling call (#548). */
export interface PendingMemberFinish {
	readonly run: () => void;
	lastError: string;
}

export interface BudgetSyncArgs {
	agentDir: string;
	cwd: string;
	planId?: string;
	rootRunId?: string;
	usedTokens: number;
	reset?: boolean;
	counters: RootRunCounters;
}

export type BudgetSyncHandler = (options: BudgetSyncArgs) => void;
export type PlanBudgetExtendHandler = (options: {
	agentDir: string;
	planId: string;
	deltaTokens: number;
}) => boolean;

export interface PiBotsRuntimeState {
	planTools: WeakMap<object, ToolDefinition>;
	runContexts: Map<string, RunContext>;
	sessionIdentities: Map<string, SessionIdentityState>;
	approvedBots: Map<string, string>;
	localSlots: Set<string>;
	activeByParent: Map<string, number>;
	rootCounters: Map<string, RootRunCounters>;
	rootRunIdsBySession: Map<string, Set<string>>;
	sessionBudgetExtensions: Map<string, number>;
	parentBridges: Map<string, ParentBridge>;
	memoryResponderAttached: WeakSet<object>;
	handoffQueryAttached: WeakSet<object>;
	waitListenerAttached: WeakSet<object>;
	budgetExtensionAttached: WeakSet<object>;
	pendingNotices: Map<string, string[]>;
	pendingMemberFinishes: Map<string, PendingMemberFinish>;
	budgetSync?: BudgetSyncHandler;
	planBudgetExtend?: PlanBudgetExtendHandler;
}

const RUNTIME_SYMBOL = Symbol.for("@gyoungwe/pi-bots/runtime-state@1");

function createFreshState(): PiBotsRuntimeState {
	return {
		planTools: new WeakMap(),
		runContexts: new Map(),
		sessionIdentities: new Map(),
		approvedBots: new Map(),
		localSlots: new Set(),
		activeByParent: new Map(),
		rootCounters: new Map(),
		rootRunIdsBySession: new Map(),
		sessionBudgetExtensions: new Map(),
		parentBridges: new Map(),
		memoryResponderAttached: new WeakSet(),
		handoffQueryAttached: new WeakSet(),
		waitListenerAttached: new WeakSet(),
		budgetExtensionAttached: new WeakSet(),
		pendingNotices: new Map(),
		pendingMemberFinishes: new Map(),
	};
}

export function getRuntimeState(): PiBotsRuntimeState {
	const host = globalThis as Record<symbol, PiBotsRuntimeState | undefined>;
	const existing = host[RUNTIME_SYMBOL];
	if (existing) return existing;
	const created = createFreshState();
	host[RUNTIME_SYMBOL] = created;
	return created;
}

export function getOrCreateRootCounters(rootRunId: string): RootRunCounters {
	const state = getRuntimeState();
	const existing = state.rootCounters.get(rootRunId);
	if (existing) return existing;
	const runs = listRunRecords({ rootRunId });
	const planId = runs.find((run) => run.planId)?.planId;
	const created: RootRunCounters = {
		totalRuns: runs.length,
		activeByParent: new Map(),
		pairRounds: new Map(),
		totalTokens: runs.reduce((sum, run) => {
			const val = run.effectiveTokenUsage ?? run.tokenUsage;
			return sum + (typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0);
		}, 0),
		rootRunId,
		...(planId ? { planId } : {}),
	};
	for (const run of runs) {
		const key = `${run.from}->${run.to}`;
		created.pairRounds.set(key, Math.max(created.pairRounds.get(key) ?? 0, run.round));
	}
	state.rootCounters.set(rootRunId, created);
	return created;
}

export function rekeyChildRuntimeContext(
	oldSessionId: string,
	newSessionId: string,
	runCtx: RunContext,
): void {
	if (oldSessionId === newSessionId) return;
	const state = getRuntimeState();
	if (!state.runContexts.has(oldSessionId) && state.runContexts.has(newSessionId)) return;
	state.runContexts.delete(oldSessionId);
	state.runContexts.set(newSessionId, { ...runCtx, sessionId: newSessionId });
	const bridge = state.parentBridges.get(oldSessionId);
	if (bridge) {
		state.parentBridges.delete(oldSessionId);
		state.parentBridges.set(newSessionId, bridge);
	}
}

export function deleteChildRuntimeContext(sessionId: string): void {
	const state = getRuntimeState();
	state.runContexts.delete(sessionId);
	state.parentBridges.delete(sessionId);
}

export function resetRuntimeStateForTests(): void {
	const host = globalThis as Record<symbol, PiBotsRuntimeState | undefined>;
	host[RUNTIME_SYMBOL] = createFreshState();
}
