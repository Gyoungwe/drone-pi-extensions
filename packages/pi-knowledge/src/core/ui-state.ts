import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KnowledgeBinding, KnowledgeConfigApi } from "./config.js";
import * as compatibilityConfig from "./config.js";
import type { SessionIdentityContext } from "./extension-helpers.js";
import { type FlowCard, type FlowEvent, failureCard } from "./flow-cards.js";
import { compatibilityKnowledgeRuntimeHost, type KnowledgeRuntimeHost } from "./runtime-host.js";
import {
	deriveStages,
	knowledgeExcerpt as flowExcerpt,
	flowSearchView,
	isAnswerStats,
	type KnowledgeFlow,
	type KnowledgeFlowPage,
	type KnowledgeFlowProof,
	type KnowledgeFlowRead,
	type KnowledgeFlowSearchResult,
	type LocalAnswerStats,
	mergeCard,
	publicationPhase,
	specialistView,
	validCard,
} from "./ui-flow-model.js";

export type { KnowledgeFlow } from "./ui-flow-model.js";

/** Hook and tool contexts; flows key on the session identity when the context carries one. */
type UiContext = SessionIdentityContext & { cwd?: string };
type UiEvent = { kind: string; flow?: KnowledgeFlow; sequence?: number; [field: string]: unknown };
type UiListener = (event: UiEvent) => void;
/** A finished tool call; `details.cards` and builders hand over open JSON. */
type ToolOperation = FlowEvent & {
	toolName?: string;
	isError?: boolean;
};
interface UiState {
	listeners: Set<UiListener>;
	flows: Map<string | null, KnowledgeFlow>;
	seq: number;
	localAnswerStats: LocalAnswerStats;
	localAnswerStatsLoaded?: boolean;
}

export interface AnswerMetricsStorage {
	read(): Promise<{ value: unknown; version: string } | null>;
	write(value: unknown, expectedVersion: string | null): Promise<void>;
}

/** Explicit owner; constructing this API never installs a process listener. */
export function createKnowledgeUi(
	runtime: KnowledgeRuntimeHost,
	config: Pick<KnowledgeConfigApi, "knowledgeDirectory"> | undefined,
	metrics?: AnswerMetricsStorage,
) {
	const { runtimeSlot, emitProcessEvent, flowCardBuilder, toolMeta } = runtime;
	const knowledgeDirectory = () => config?.knowledgeDirectory() ?? null;
	const state = runtimeSlot<UiState>("knowledge", "ui", () => ({
		listeners: new Set(),
		flows: new Map(),
		seq: 0,
		localAnswerStats: { answered: 0, total: 0, rate: null, updatedAt: null },
	}));
	// The Pi extension and backend each bundle this package, so runtimeSlot does
	// not cross that module boundary. Forward UI facts through a versioned process
	// event so the backend copy can observe the extension copy.
	const UI_EVENT = "drone:knowledge-ui/v1";
	const uiModule = {};
	function deliverKnowledgeUi(value: UiEvent) {
		if (value.kind === "flow" && value.flow?.sessionId) {
			state.flows.set(value.flow.sessionId, structuredClone(value.flow));
			trimFlows();
		}
		state.seq = Number(value.sequence) || state.seq + 1;
		for (const fn of state.listeners) {
			try {
				fn(structuredClone(value));
			} catch {
				/* a closed UI must not fail a read/write */
			}
		}
	}
	function receiveCompatibilityEvent(payload: { origin?: unknown; event?: UiEvent } | null | undefined) {
		if (!payload || payload.origin === uiModule || !payload.event) return;
		deliverKnowledgeUi(payload.event);
	}
	const MAX_SESSIONS = 64,
		MAX_RECORDS = 40;
	const sessionId = (ctx: UiContext | null | undefined) =>
		ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || null;
	// The loop runs only while the map holds entries, so the first key exists.
	const trimFlows = () => {
		while (state.flows.size > MAX_SESSIONS) state.flows.delete(state.flows.keys().next().value ?? null);
	};
	function subscribeKnowledgeUi(listener: UiListener) {
		state.listeners.add(listener);
		return () => state.listeners.delete(listener);
	}
	function emitKnowledgeUi(event: UiEvent) {
		const value: UiEvent = { ...event, sequence: ++state.seq };
		deliverKnowledgeUi(value);
		emitProcessEvent(UI_EVENT, { event: value, origin: uiModule });
		return value;
	}
	function flowFor(id: string | null) {
		const flow = state.flows.get(id);
		return flow ? structuredClone(flow) : null;
	}
	// The local-answer metric outlives a restart: it is small host-observed telemetry
	// kept next to the app's knowledge state (never inside the user's Vault).
	const metricsFile = () => {
		try {
			const dir = knowledgeDirectory();
			return dir ? join(dir, "answer-metrics.json") : null;
		} catch {
			return null;
		}
	};
	function loadAnswerStats() {
		if (state.localAnswerStatsLoaded) return;
		state.localAnswerStatsLoaded = true;
		const file = metricsFile();
		if (!file) return;
		try {
			const saved = JSON.parse(readFileSync(file, "utf8"));
			const answered = Math.max(0, Math.floor(Number(saved?.answered) || 0));
			const total = Math.max(answered, Math.floor(Number(saved?.total) || 0));
			state.localAnswerStats = {
				answered,
				total,
				rate: total ? answered / total : null,
				updatedAt: Number(saved?.updatedAt) || null,
			};
		} catch {
			/* missing or unreadable metrics start from zero */
		}
	}
	function saveAnswerStats() {
		const file = metricsFile();
		if (!file) return;
		try {
			mkdirSync(join(file, ".."), { recursive: true });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(state.localAnswerStats));
			renameSync(tmp, file);
		} catch {
			/* telemetry must never fail a turn */
		}
	}
	/** Aggregate used by the knowledge overview when no session is selected. */
	function knowledgeAnswerRate() {
		// The persisted file is the host-owned source of truth across restarts.
		state.localAnswerStatsLoaded = false;
		loadAnswerStats();
		return structuredClone(state.localAnswerStats);
	}
	function beginKnowledgeFlow(ctx: UiContext, binding: KnowledgeBinding | null) {
		const id = sessionId(ctx);
		if (!id) return;
		const flow: KnowledgeFlow = {
			sessionId: id,
			turnId: randomUUID(),
			vaultId: binding?.vaultId || null,
			bindingRevision: binding?.revision || null,
			vault: binding?.vault || null,
			project: null,
			phase: binding ? "preparing" : "unconfigured",
			updatedAt: Date.now(),
			navigation: [],
			reads: [],
			search: null,
			publication: null,
			localAnswer: false,
			localAnswerRate: { ...state.localAnswerStats },
			cards: [],
		};
		state.flows.delete(id);
		state.flows.set(id, flow);
		trimFlows();
		updateKnowledgeFlow(ctx, {});
	}
	function updateKnowledgeFlow(ctx: UiContext, patch: Partial<KnowledgeFlow>) {
		const id = sessionId(ctx),
			old = state.flows.get(id);
		if (!old) return;
		const next: KnowledgeFlow = { ...old, ...patch, updatedAt: Date.now() };
		next.stages = deriveStages(next);
		state.flows.set(id, next);
		emitKnowledgeUi({ kind: "flow", flow: next });
	}
	function noteKnowledgeRead(ctx: UiContext, page: KnowledgeFlowPage) {
		const id = sessionId(ctx),
			old = state.flows.get(id);
		if (!old) return;
		const row: KnowledgeFlowRead = {
			path: page.path,
			hash: page.hash || null,
			startLine: page.startLine || 0,
			endLine: page.endLine || 0,
			title: String(page.title || page.path).slice(0, 200),
			excerpt: flowExcerpt(page.text),
			missing: !!page.missing,
			truncated: !!page.truncated,
			kind: /(?:^|\/)Wiki\//.test(page.path) ? "wiki" : "evidence",
		};
		const reads = [...old.reads.filter((x) => x.path !== row.path), row].slice(-MAX_RECORDS);
		updateKnowledgeFlow(ctx, { reads, phase: row.kind === "wiki" ? "reading-wiki" : "reading-evidence" });
	}
	async function updatePublicationFlow(ctx: UiContext, proof: KnowledgeFlowProof) {
		const id = sessionId(ctx);
		const current = state.flows.get(id);
		if (!current) return;
		const completed = ["released", "no-hits"].includes(proof.status ?? "");
		// A released answer with a current knowledge search is a host-observed local
		// answer. Count each turn once; the metric is deliberately bounded to the
		// current host process and never inferred from model text.
		if (completed && !current.localAnswerRecorded) {
			let version: string | null = null;
			if (metrics) {
				const saved = await metrics.read();
				version = saved?.version ?? null;
				if (saved === null) state.localAnswerStats = { answered: 0, total: 0, rate: null, updatedAt: null };
				else {
					const value = saved.value;
					if (!isAnswerStats(value)) throw new Error("Invalid knowledge answer metrics");
					state.localAnswerStats = { ...value, rate: value.total ? value.answered / value.total : null };
				}
			} else loadAnswerStats();
			const answered = Boolean(current.search && current.search.hits > 0);
			const nextStats = {
				answered: state.localAnswerStats.answered + (answered ? 1 : 0),
				total: state.localAnswerStats.total + 1,
				rate: (state.localAnswerStats.answered + (answered ? 1 : 0)) / (state.localAnswerStats.total + 1),
				updatedAt: Date.now(),
			};
			if (metrics) await metrics.write(nextStats, version);
			state.localAnswerStats = nextStats;
			if (!metrics) saveAnswerStats();
			current.localAnswerRecorded = true;
		}
		const phase = publicationPhase(proof.status);
		updateKnowledgeFlow(ctx, {
			phase,
			localAnswer: completed && (current.search?.hits ?? 0) > 0,
			localAnswerRate: { ...state.localAnswerStats },
			publication: {
				status: proof.status,
				warnings: Array.isArray(proof.warnings) ? proof.warnings.slice(0, 6) : [],
				reason: proof.reason || null,
				paths: Array.isArray(proof.paths) ? proof.paths.slice(0, 6) : [],
				scientificallyVerified: false,
			},
		});
	}
	function requestWikiReviewUi(ctx: UiContext, id: unknown = "") {
		const sid = sessionId(ctx);
		if (!sid) return false;
		emitKnowledgeUi({ kind: "open-review", sessionId: sid, id: String(id || "") });
		return state.listeners.size > 0;
	}
	function notifyKnowledgeUi(text: unknown, severity = "info", id: string | null = null) {
		if (typeof text !== "string" || !text.trim()) return;
		emitKnowledgeUi({
			kind: "notice",
			id: randomUUID(),
			sessionId: id,
			severity: ["info", "warning", "error"].includes(severity) ? severity : "info",
			text: text.slice(0, 2000),
		});
	}
	function invalidateKnowledgeUi() {
		emitKnowledgeUi({ kind: "invalidate" });
	}
	function clearKnowledgeFlow(id: string | null) {
		state.flows.delete(id);
	}

	function noteKnowledgeSearch(ctx: UiContext, found: KnowledgeFlowSearchResult, wikiOnly = false) {
		updateKnowledgeFlow(ctx, {
			phase: wikiOnly ? "reading-wiki" : "reading-evidence",
			search: flowSearchView(found, wikiOnly),
		});
	}
	const MAX_CARDS = 32;
	/**
	 * 挂钩 3 单一入口：工具结束后把它贡献的回执卡合并进 flow.cards。
	 * 卡片来源：① 工具结果 `details.cards[]`；② 工具元数据 `drone.flowCards(event)`；
	 * ③ 声明了 `drone.flow` 的工具出错时的失败卡。核心不再按工具名分支。
	 */
	function noteKnowledgeOperation(ctx: UiContext, event: ToolOperation | null | undefined) {
		const id = sessionId(ctx),
			old = state.flows.get(id);
		if (!old || !event?.toolName) return;
		// Host metadata is open JSON; a non-function builder still fails inside the try below.
		const meta = toolMeta(event.toolName) as { flow?: unknown } | null | undefined;
		const builder = flowCardBuilder(event.toolName) as ((event: ToolOperation) => unknown) | null | undefined;
		const produced: unknown[] = [];
		if (event.isError) {
			if (meta?.flow || builder) produced.push(failureCard(event));
		} else {
			// Tool details are open JSON; `cards` is the only field read here.
			const declared = (event.result?.details as { cards?: unknown } | null | undefined)?.cards;
			if (Array.isArray(declared)) produced.push(...declared);
			if (builder) {
				try {
					const built = builder(event);
					if (Array.isArray(built)) produced.push(...built);
					else if (built) produced.push(built);
				} catch {
					/* a card builder must never fail the tool result */
				}
			}
		}
		const cards = produced.map(validCard).filter((card): card is FlowCard => Boolean(card));
		if (!cards.length) return;
		const next = [...(old.cards || [])];
		for (const card of cards) {
			const at = next.findIndex((x) => x.key === card.key);
			const merged = mergeCard(at < 0 ? null : next[at], card);
			if (at < 0) next.push(merged);
			else next.splice(at, 1, merged);
		}
		updateKnowledgeFlow(ctx, { cards: next.slice(-MAX_CARDS) });
	}

	function noteKnowledgeSpecialist(ctx: UiContext, run: Record<string, unknown>) {
		const id = sessionId(ctx),
			old = state.flows.get(id);
		if (!old) return;
		const safe = specialistView(run);
		const specialists = [...(old.specialists || [])],
			at = specialists.findIndex((x) => x.id === safe.id);
		if (at < 0) specialists.push(safe);
		else specialists[at] = safe;
		updateKnowledgeFlow(ctx, { specialists: specialists.slice(-8) });
	}
	function publicationKnowledgeFlow(ctx: UiContext, proof: KnowledgeFlowProof) {
		return metrics
			? runtime.runRuntimeExclusive("knowledge-ui", "answer-metrics", () => updatePublicationFlow(ctx, proof))
			: updatePublicationFlow(ctx, proof);
	}

	return {
		dispose: () => {
			state.listeners.clear();
			state.flows.clear();
		},
		subscribeKnowledgeUi,
		emitKnowledgeUi,
		flowFor,
		knowledgeAnswerRate,
		beginKnowledgeFlow,
		updateKnowledgeFlow,
		noteKnowledgeRead,
		publicationKnowledgeFlow,
		requestWikiReviewUi,
		notifyKnowledgeUi,
		invalidateKnowledgeUi,
		clearKnowledgeFlow,
		knowledgeExcerpt: flowExcerpt,
		noteKnowledgeSearch,
		noteKnowledgeOperation,
		noteKnowledgeSpecialist,
		receiveCompatibilityEvent,
	};
}

// pi-knowledge 0.2 compatibility only. Delete when native/Desktop composition
// shares one explicit 0.3 owner and no host consumer imports these facades.
const compatibilityKnowledgeUi = createKnowledgeUi(compatibilityKnowledgeRuntimeHost, compatibilityConfig);
process.on("drone:knowledge-ui/v1", compatibilityKnowledgeUi.receiveCompatibilityEvent);
export const {
	subscribeKnowledgeUi,
	emitKnowledgeUi,
	flowFor,
	knowledgeAnswerRate,
	beginKnowledgeFlow,
	updateKnowledgeFlow,
	noteKnowledgeRead,
	publicationKnowledgeFlow,
	requestWikiReviewUi,
	notifyKnowledgeUi,
	invalidateKnowledgeUi,
	clearKnowledgeFlow,
	knowledgeExcerpt,
	noteKnowledgeSearch,
	noteKnowledgeOperation,
	noteKnowledgeSpecialist,
} = compatibilityKnowledgeUi;
