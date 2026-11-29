import { resolve } from "node:path";
import type { KnowledgeBinding } from "../core/config.js";
import { sessionIdentity, type TopicForContinuation } from "../core/extension-helpers.js";
import {
	type KnowledgeRecoveryCheckpoint,
	parseKnowledgeRecoveryCheckpoint,
} from "../core/recovery-checkpoint.js";
import { createTaskFeedback, type TaskFeedback } from "../core/task-feedback.js";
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
import { requireTurn } from "./knowledge-interface-turn.js";

const RECOVERY_TYPE = "drone-knowledge-recovery-v1";

/** Same-session Pi event-bus payloads, as the Drone host emits them. */
type VersionedPayload = { version?: number } | null | undefined;
type TaskRuntimePayload =
	| { version?: number; registry?: { journal?: KnowledgeTaskRuntime } }
	| null
	| undefined;
type RuntimePayload =
	| { version?: number; runtime?: { knowledge?: { reviewer?: unknown } } }
	| null
	| undefined;

/** The borrowed task journal, read structurally (the session port types it `unknown`). */
export interface KnowledgeTaskRuntime {
	configure?(ports: { readKnowledgeBinding: unknown }): void;
	isAutoContinuation?(message: unknown): boolean;
	snapshot(): { id?: string | null; goal: string };
}

/** A recorded read before persistence; the checkpoint parser rejects a missing session id. */
export type KnowledgeRecoveryRecord = Omit<KnowledgeRecoveryCheckpoint["records"][number], "sessionId"> & {
	sessionId: string | null;
};

export interface KnowledgeSessionBase {
	removeAcceptance: (() => void) | undefined;
	getTaskRuntime: () => KnowledgeTaskRuntime | null;
	recovery: Map<string, KnowledgeRecoveryRecord>;
	recoveryScope: string | null;
	/** Only the legacy eviction bus saves without a context; it never has session ports. */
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
}

/** The hidden navigation message; a revalidation may rebuild it from `content` alone. */
export interface KnowledgeBootstrap {
	role?: "custom";
	customType?: string;
	display?: boolean;
	timestamp?: number;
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
	turnKnowledgeRequested: boolean;
	turnBinding: KnowledgeBinding | null;
	preparing: Promise<unknown> | null;
	explainerArchived: boolean;
	specialists: KnowledgeSpecialists;
	toolBudget: ToolBudget;
	feedback: TaskFeedback;
	publication: ReturnType<KnowledgeInterfaceApi["registerAnswerPublication"]>;
}

/** The full native/legacy interface requires the official same-session Pi bus. */
function registerAcceptance(api: KnowledgeInterfaceApi, pi: KnowledgePi, readOnly: boolean) {
	// Managed read-only sessions use a separate two-tool adapter.
	if (readOnly) return undefined;
	let removeAcceptance: (() => void) | undefined;
	const declaration = { version: 1, kind: "wiki_review", definition: api.registerWikiReviewAcceptance() };
	if (api.session) removeAcceptance = api.session.registerAcceptance(declaration.definition);
	else {
		const publishAcceptance = () => pi.events.emit("drone:acceptance-verifier/v1", declaration);
		removeAcceptance = pi.events.on("drone:acceptance-verifier/request/v1", (payload: VersionedPayload) => {
			if (payload?.version === 1) publishAcceptance();
		});
		publishAcceptance();
	}
	pi.on("session_shutdown", () => removeAcceptance?.());
	return removeAcceptance;
}

function createTaskRuntimeReader(
	api: KnowledgeInterfaceApi,
	pi: KnowledgePi,
	readOnly: boolean,
): () => KnowledgeTaskRuntime | null {
	return () => {
		// The session port types the borrowed journal `unknown`; it is read structurally.
		if (api.session) return api.session.taskRuntime() as KnowledgeTaskRuntime | null;
		if (readOnly || !pi.events) return null;
		// Asserted so control flow keeps the type the synchronous emit below may assign.
		let taskRuntime = null as KnowledgeTaskRuntime | null;
		// Consume only a task owner already registered on this session's official Pi event bus.
		const unsubscribe = pi.events.on("drone:task-runtime/v1", (payload: TaskRuntimePayload) => {
			if (payload?.version === 1 && payload.registry?.journal) taskRuntime = payload.registry.journal;
		});
		try {
			pi.events.emit("drone:task-runtime/request/v1", { version: 1 });
		} finally {
			unsubscribe();
		}
		taskRuntime?.configure?.({ readKnowledgeBinding: api.readKnowledgeBinding });
		return taskRuntime;
	};
}

async function saveRecovery(
	api: KnowledgeInterfaceApi,
	pi: KnowledgePi,
	base: KnowledgeSessionBase,
	ctx: KnowledgeHookContext | undefined,
) {
	if (!base.recoveryScope) return;
	const data = { scope: base.recoveryScope, records: [...base.recovery.values()].slice(-8) };
	if (api.session) {
		// Session ports always save with a hook context (see KnowledgeSessionBase.saveRecovery).
		const receipt = await api.session.appendRecord(RECOVERY_TYPE, data, ctx as KnowledgeHookContext);
		if (receipt.durability !== "durable")
			throw new Error("Knowledge recovery checkpoint is deferred; no durable recovery was recorded");
	} else pi.appendEntry(RECOVERY_TYPE, data);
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
	const result = api.session ? await api.session.readRecords(ctx) : null;
	if (result?.state === "needs-reopen")
		throw new Error("Session records need reopening before knowledge recovery");
	const entries = result
		? result.records.map((record) => ({ customType: record.type, data: record.data }))
		: ctx.sessionManager.getBranch();
	const next = recoveredRecords(entries, scope, ctx);
	base.recovery.clear();
	for (const [id, record] of next) base.recovery.set(id, record);
	base.recoveryScope = scope;
}

function registerRecovery(api: KnowledgeInterfaceApi, pi: KnowledgePi, base: KnowledgeSessionBase) {
	if (!api.session)
		pi.events.on("drone:context-evicted", async (e: { sessionId?: string; toolCallIds?: string[] }) => {
			let changed = false;
			for (const r of base.recovery.values())
				if (r.sessionId === e.sessionId && e.toolCallIds?.includes(r.id)) {
					r.evicted = true;
					changed = true;
				}
			if (changed) await base.saveRecovery();
		});
	pi.on("session_tree", async (_e: unknown, ctx: KnowledgeHookContext) => {
		base.recoveryScope = null;
		await base.attachRecovery(ctx);
	});
}

/** Session wiring that exists even when no Vault is available: acceptance, task runtime and recovery. */
export function registerSessionBase(api: KnowledgeInterfaceApi, host: unknown, readOnly: boolean) {
	const pi = host as KnowledgePi;
	const removeAcceptance = registerAcceptance(api, pi, readOnly);
	const getTaskRuntime = createTaskRuntimeReader(api, pi, readOnly);
	if (!api.session) getTaskRuntime();
	pi.on("session_start", async (_event: unknown, context: KnowledgeHookContext) => {
		if (api.session) await api.session.initialize(context);
		getTaskRuntime();
	});
	pi.on("session_tree", getTaskRuntime);
	const base: KnowledgeSessionBase = {
		removeAcceptance,
		getTaskRuntime,
		recovery: new Map(),
		recoveryScope: null,
		saveRecovery: (ctx) => saveRecovery(api, pi, base, ctx),
		attachRecovery: (ctx) => attachRecovery(api, base, ctx),
	};
	registerRecovery(api, pi, base);
	return base;
}

/** Without a Vault the interface keeps only the acceptance lifecycle. */
export function unavailableSession(base: KnowledgeSessionBase): KnowledgeSessionHandle {
	return {
		setupCompleted: () => undefined,
		beforeStart: async () => ({}),
		withTurnBinding: async (_ctx, operation) => operation(),
		dispose: async () => {
			base.removeAcceptance?.();
		},
	};
}

/** Per-session turn state; every hook and tool module reads and writes this one object. */
export function createSessionState(
	api: KnowledgeInterfaceApi,
	host: unknown,
	base: KnowledgeSessionBase,
	{ readOnly, runtime }: { readOnly: boolean; runtime: unknown },
): KnowledgeSessionState {
	const pi = host as KnowledgePi;
	// The four owner ports below close over `s`, so they are attached right after it exists.
	const s = {
		api,
		pi,
		readOnly,
		// recoveryScope stays on base: only its own save/attach closures read it.
		removeAcceptance: base.removeAcceptance,
		getTaskRuntime: base.getTaskRuntime,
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
		turnKnowledgeRequested: false,
		turnBinding: null,
		preparing: null,
		explainerArchived: false,
	} as KnowledgeSessionState;
	s.specialists = api.createKnowledgeSpecialists(pi, {
		getCurrent: (ctx: KnowledgeHookContext) => requireTurn(s, ctx),
		readOnly,
	});
	s.toolBudget = createToolBudget();
	s.feedback = createTaskFeedback();
	s.publication = api.registerAnswerPublication(pi, {
		runtime,
		getCurrent: (ctx) => requireTurn(s, ctx),
		evidenceOnly: readOnly,
		getDeliveryFooter: () => s.deliveryFooter,
		getTaskFeedback: () => s.feedback,
		getTaskRuntime: base.getTaskRuntime,
		// The backend may inject a bounded, host-observed metacognitive snapshot
		// on the current turn. Missing snapshots keep legacy operational turns
		// compatible; when supplied, the publication gate fails closed.
		getMetacognition: (_ctx, turn) => turn?.metacognition ?? null,
	});
	return s;
}

/**
 * Dynamic extensions initialize before inline host factories. The host announces its
 * per-backend runtime after this listener is registered; publication attaches only its
 * explicit bridge and leaves knowledge-service runtime state in the CLI-compatible slot.
 */
export function attachLegacyRuntime(s: KnowledgeSessionState) {
	const { pi, publication } = s;
	pi.events?.on?.("drone:runtime/v1", (payload: RuntimePayload) => {
		if (payload?.version !== 1 || !payload.runtime || typeof payload.runtime !== "object") return;
		publication.attachRuntime?.(payload.runtime);
		publication.attachReviewer?.(payload.runtime.knowledge?.reviewer);
	});
	// The host factory may run before or after dynamic extensions. A request
	// handshake makes the runtime handoff order-independent without a global
	// mutable bridge.
	pi.events?.emit?.("drone:runtime/request/v1", { version: 1 });
}
