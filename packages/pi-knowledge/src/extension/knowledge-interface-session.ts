import { resolve } from "node:path";
import type { KnowledgeBinding } from "../core/config.js";
import { sessionIdentity, type TopicForContinuation } from "../core/extension-helpers.js";
import type { KnowledgeScopeMode } from "../core/index-search-scope.js";
import {
	type KnowledgeRecoveryCheckpoint,
	parseKnowledgeRecoveryCheckpoint,
} from "../core/recovery-checkpoint.js";
import { createToolBudget, type ToolBudget } from "../core/tool-budget.js";
import type { KnowledgeSessionHandle } from "./knowledge-interface-lifecycle.js";
import type {
	KnowledgeHookContext,
	KnowledgeInterfaceApi,
	KnowledgePi,
	KnowledgeServicePort,
	KnowledgeSpecialists,
	KnowledgeToolArgs,
	KnowledgeTopicMemory,
} from "./knowledge-interface-shared.js";
import {
	type NavigationErrorDetails,
	type NavigationErrorKind,
	type NavigationFailureTracker,
	requireTurn,
} from "./knowledge-interface-turn.js";

const RECOVERY_TYPE = "drone-knowledge-recovery-v1";
export const CONTEXT_EVICTED_EVENT = "pi-knowledge:host.context-evicted";

/** A recorded read before persistence; the checkpoint parser rejects a missing session id. */
export type KnowledgeRecoveryRecord = Omit<KnowledgeRecoveryCheckpoint["records"][number], "sessionId"> & {
	sessionId: string | null;
};

export interface KnowledgeSessionBase {
	removeRecovery: (() => void) | undefined;
	recovery: Map<string, KnowledgeRecoveryRecord>;
	recoveryScope: string | null;
	saveRecovery(ctx?: KnowledgeHookContext): Promise<void>;
	attachRecovery(ctx: KnowledgeHookContext): Promise<void>;
}

export interface KnowledgeTurn {
	service: KnowledgeServicePort;
	binding: KnowledgeBinding;
	ticket: string;
	cwd: string;
	project: string;
	query: string;
	scopeMode?: KnowledgeScopeMode;
	projectAliases?: string[];
}

/** The hidden navigation message; a revalidation may rebuild it from `content` alone. */
export interface KnowledgeBootstrap {
	role?: "custom";
	customType?: string;
	display?: boolean;
	timestamp?: number;
	details?: NavigationErrorDetails;
	content: string;
}

/** Topic-memory records are core/topic-memory.ts JSON (still type-unchecked); fields read here. */
export interface KnowledgeTopic extends TopicForContinuation {
	id: string;
	title?: string;
	status?: string;
}

export interface KnowledgeSessionState extends Omit<KnowledgeSessionBase, "recoveryScope"> {
	api: KnowledgeInterfaceApi;
	pi: KnowledgePi;
	readOnly: boolean;
	disposed: boolean;
	current: KnowledgeTurn | null;
	bootstrap: KnowledgeBootstrap | null;
	activeTopic: KnowledgeTopic | null;
	topicMemory: KnowledgeTopicMemory | null;
	sessionScopeId: string | null;
	awaitingUserStart: boolean;
	explicitTopicProposal: boolean;
	deliveryFooter: string | null;
	toolInputs: Map<string, KnowledgeToolArgs>;
	turnPrompt: string;
	turnKnowledgeRequested: boolean;
	turnHarnessDecision: boolean | null;
	navigationErrorRecorded: boolean;
	navigationErrorKind: NavigationErrorKind | null;
	navigationErrorDetails: NavigationErrorDetails | null;
	navigationFailureTracker: NavigationFailureTracker | null;
	turnBinding: KnowledgeBinding | null;
	preparing: Promise<unknown> | null;
	explainerArchived: boolean;
	specialists: KnowledgeSpecialists;
	toolBudget: ToolBudget;
}

async function saveRecovery(
	api: KnowledgeInterfaceApi,
	pi: KnowledgePi,
	base: KnowledgeSessionBase,
	ctx: KnowledgeHookContext | undefined,
) {
	if (!base.recoveryScope) return;
	const data = { scope: base.recoveryScope, records: [...base.recovery.values()].slice(-8) };
	pi.appendEntry(RECOVERY_TYPE, data);
}

function recoveredRecords(
	entries: { customType?: string; data?: unknown }[],
	scope: string,
	ctx: KnowledgeHookContext,
) {
	const next = new Map<string, KnowledgeRecoveryRecord>();
	for (const entry of entries) {
		if (entry.customType !== RECOVERY_TYPE) continue;
		const checkpoint = parseKnowledgeRecoveryCheckpoint(entry.data);
		if (checkpoint.scope !== scope) continue;
		next.clear();
		for (const record of checkpoint.records) {
			if (record.sessionId !== sessionIdentity(ctx))
				throw new Error("Knowledge recovery record has a foreign session identity");
			next.set(record.id, record);
		}
	}
	return next;
}

async function attachRecovery(
	api: KnowledgeInterfaceApi,
	base: KnowledgeSessionBase,
	ctx: KnowledgeHookContext,
) {
	const scope = `${sessionIdentity(ctx)}:${resolve(ctx.cwd)}`;
	if (scope === base.recoveryScope) return;
	const next = recoveredRecords(ctx.sessionManager.getBranch(), scope, ctx);
	base.recovery.clear();
	for (const [id, record] of next) base.recovery.set(id, record);
	base.recoveryScope = scope;
}

function registerRecovery(pi: KnowledgePi, base: KnowledgeSessionBase) {
	const unsubscribe = pi.events?.on?.(
		CONTEXT_EVICTED_EVENT,
		async (e: { sessionId?: string; toolCallIds?: string[] }) => {
			let changed = false;
			for (const r of base.recovery.values())
				if (r.sessionId === e.sessionId && e.toolCallIds?.includes(r.id)) {
					r.evicted = true;
					changed = true;
				}
			if (changed) await base.saveRecovery();
		},
	);
	pi.on("session_tree", async (_e: unknown, ctx: KnowledgeHookContext) => {
		base.recoveryScope = null;
		await base.attachRecovery(ctx);
	});
	pi.on("session_shutdown", () => unsubscribe?.());
	return unsubscribe;
}

/** Session wiring that exists even when no Vault is available: evidence recovery. */
export function registerSessionBase(api: KnowledgeInterfaceApi, host: unknown, _readOnly: () => boolean) {
	const pi = host as KnowledgePi;
	const base: KnowledgeSessionBase = {
		removeRecovery: undefined,
		recovery: new Map(),
		recoveryScope: null,
		saveRecovery: (ctx) => saveRecovery(api, pi, base, ctx),
		attachRecovery: (ctx) => attachRecovery(api, base, ctx),
	};
	base.removeRecovery = registerRecovery(pi, base);
	return base;
}

/** Without a Vault the interface keeps only the recovery lifecycle. */
export function unavailableSession(base: KnowledgeSessionBase): KnowledgeSessionHandle {
	return {
		setupCompleted: () => undefined,
		beforeStart: async () => ({}),
		withTurnBinding: async (_ctx, operation) => operation(),
		dispose: async () => {
			base.removeRecovery?.();
		},
	};
}

/** Per-session turn state; every hook and tool module reads and writes this one object. */
export function createSessionState(
	api: KnowledgeInterfaceApi,
	host: unknown,
	base: KnowledgeSessionBase,
	readOnly: () => boolean,
): KnowledgeSessionState {
	const pi = host as KnowledgePi;
	// The owner ports below close over `s`, so they are attached right after it exists.
	const s = {
		api,
		pi,
		get readOnly() {
			return readOnly();
		},
		// recoveryScope stays on base: only its own save/attach closures read it.
		removeRecovery: base.removeRecovery,
		recovery: base.recovery,
		saveRecovery: base.saveRecovery,
		attachRecovery: base.attachRecovery,
		disposed: false,
		current: null,
		bootstrap: null,
		activeTopic: null,
		topicMemory: null,
		sessionScopeId: null,
		awaitingUserStart: false,
		explicitTopicProposal: false,
		deliveryFooter: null,
		toolInputs: new Map(),
		turnPrompt: "",
		turnKnowledgeRequested: false,
		turnHarnessDecision: null,
		navigationErrorRecorded: false,
		navigationErrorKind: null,
		navigationErrorDetails: null,
		navigationFailureTracker: null,
		turnBinding: null,
		preparing: null,
		explainerArchived: false,
	} as KnowledgeSessionState;
	s.specialists = api.createKnowledgeSpecialists(pi, {
		getCurrent: (ctx: KnowledgeHookContext) => requireTurn(s, ctx),
		readOnly,
	});
	s.toolBudget = createToolBudget();
	return s;
}
