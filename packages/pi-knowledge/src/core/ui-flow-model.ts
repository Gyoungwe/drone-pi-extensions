import { type FlowCard, type FlowCardInput, flowCard } from "./flow-cards.js";

/** Host-observed local-answer telemetry; `rate` stays null until a turn is counted. */
export interface LocalAnswerStats {
	answered: number;
	total: number;
	rate: number | null;
	updatedAt: number | null;
}
export interface KnowledgeFlowRead {
	path: string;
	hash: string | null;
	startLine: number;
	endLine: number;
	title: string;
	excerpt: string;
	missing: boolean;
	truncated: boolean;
	kind: "wiki" | "evidence";
}
export interface KnowledgeFlowSearch {
	query: string;
	wikiOnly: boolean;
	hits: number;
	complete: unknown;
	coverage: unknown;
	revision: unknown;
	previews: Record<string, unknown>[];
}
export interface KnowledgeFlowPublication {
	status: string | undefined;
	warnings: unknown[];
	reason: unknown;
	paths: unknown[];
	scientificallyVerified: false;
}
export interface KnowledgeFlowStages {
	navigation: boolean;
	wiki: boolean;
	search: boolean;
	publication: boolean;
}
/** One session's knowledge flow; callers patch further open fields such as `navigation`. */
export interface KnowledgeFlow {
	[field: string]: unknown;
	sessionId: string;
	turnId: string;
	vaultId: string | null;
	bindingRevision: number | null;
	vault: string | null;
	project: string | null;
	phase: string;
	updatedAt: number;
	navigation: { missing?: unknown }[];
	reads: KnowledgeFlowRead[];
	search: KnowledgeFlowSearch | null;
	publication: KnowledgeFlowPublication | null;
	localAnswer: boolean;
	localAnswerRate: LocalAnswerStats;
	cards: FlowCard[];
	stages?: KnowledgeFlowStages;
	specialists?: Record<string, unknown>[];
	localAnswerRecorded?: boolean;
}
/** A page as the read tools return it; only these fields reach the flow. */
export interface KnowledgeFlowPage {
	path: string;
	hash?: string | null;
	startLine?: number;
	endLine?: number;
	title?: unknown;
	text?: unknown;
	missing?: unknown;
	truncated?: unknown;
	kind?: unknown;
}
export interface KnowledgeFlowSearchResult {
	query?: unknown;
	hits: KnowledgeFlowPage[];
	complete?: unknown;
	coverage?: unknown;
	revision?: unknown;
}
/** The publication proof message, as `publication.ts` records it. */
export interface KnowledgeFlowProof {
	status?: string;
	warnings?: unknown;
	reason?: unknown;
	paths?: unknown;
}

/**
 * 门控四阶段进度的**单一派生点**（导航/Wiki/检索/发布）：从权威 flow 数据算出布尔，
 * 随 flow 一并下发。渲染端只读展示、不再自行重算——同一份判定，不会 UI 与后端各说各话。
 */
export function deriveStages(flow: KnowledgeFlow): KnowledgeFlowStages {
	return {
		navigation: (flow.navigation || []).some((p) => !p.missing),
		wiki: (flow.reads || []).some((p) => p.kind === "wiki" && !p.missing && p.endLine >= p.startLine),
		search: !!flow.search && !flow.search.wikiOnly,
		publication: ["released", "no-hits"].includes(flow.publication?.status || ""),
	};
}

// Whitelisted tool facts only: never expose assistant thoughts or unchecked answer drafts.
export function knowledgeExcerpt(text: unknown, limit = 320): string {
	return String(text || "")
		.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
		.replaceAll(/<!--[\s\S]*?-->/g, "")
		.replaceAll(/\s+/g, " ")
		.trim()
		.slice(0, limit);
}

/** Stored metrics arrive as open JSON: the counters are validated, other fields pass through as before. */
export function isAnswerStats(value: unknown): value is LocalAnswerStats {
	if (!value || typeof value !== "object") return false;
	const { answered, total } = value as Record<string, unknown>;
	return (
		typeof answered === "number" &&
		typeof total === "number" &&
		Number.isSafeInteger(answered) &&
		Number.isSafeInteger(total) &&
		answered >= 0 &&
		total >= answered
	);
}

export function publicationPhase(status: string | undefined): string {
	return status === "setup-complete"
		? "setup-complete"
		: status === "released"
			? "released"
			: status === "no-hits"
				? "no-hits"
				: status === "blocked"
					? "blocked"
					: status === "evidence-only"
						? "evidence-only"
						: status === "unconfigured"
							? "unconfigured"
							: "checking";
}

export function flowSearchView(found: KnowledgeFlowSearchResult, wikiOnly: boolean): KnowledgeFlowSearch {
	return {
		query: String(found.query || "").slice(0, 2000),
		wikiOnly,
		hits: found.hits.length,
		complete: found.complete,
		coverage: found.coverage,
		revision: found.revision,
		previews: found.hits.slice(0, 6).map((p) => ({
			path: p.path,
			title: String(p.title || p.path).slice(0, 200),
			excerpt: knowledgeExcerpt(p.text),
			hash: p.hash,
			startLine: p.startLine,
			endLine: p.endLine,
			kind: p.kind,
		})),
	};
}

const empty = (value: unknown) =>
	value === null || value === undefined || value === "" || value === "unknown";
/** 同键合并：新卡覆盖旧卡，但空值 / unknown 不抹掉已知事实（例如后来的核对不会丢掉已知笔记路径）。 */
export function mergeCard(previous: FlowCard | null, next: FlowCard): FlowCard {
	if (!previous) return next;
	const fields = [...(previous.fields || [])];
	for (const field of next.fields || []) {
		const at = fields.findIndex((f) => f.label === field.label);
		if (at < 0) {
			fields.push(field);
			continue;
		}
		const old = fields[at];
		fields[at] = {
			...old,
			...field,
			value: empty(field.value) ? old.value : field.value,
			tone: empty(field.value) ? old.tone : field.tone,
			code: empty(field.code) ? (old.code ?? null) : field.code,
			note: empty(field.note) ? (old.note ?? null) : field.note,
		};
	}
	const links = [...(previous.links || [])];
	for (const link of next.links || [])
		if (!links.some((l) => l.kind === link.kind && l.target === link.target)) links.push(link);
	return {
		...previous,
		...next,
		title:
			next.provisionalTitle && previous.title && !previous.provisionalTitle ? previous.title : next.title,
		provisionalTitle: !!next.provisionalTitle && previous.provisionalTitle !== false,
		subtitle: next.subtitle ?? previous.subtitle ?? null,
		detail: next.detail ?? previous.detail ?? null,
		path: next.path ?? previous.path ?? null,
		fields,
		links,
	};
}

/** Tool results and card builders hand over open JSON; only keyed objects become cards. */
export function validCard(card: unknown): FlowCard | null {
	if (!card || typeof card !== "object" || !("key" in card) || typeof card.key !== "string" || !card.key)
		return null;
	const input = card as FlowCardInput;
	return flowCard({ ...input, fields: input.fields, links: input.links });
}

const SPECIALIST_FIELDS = [
	"id",
	"role",
	"name",
	"label",
	"status",
	"decision",
	"reasonCode",
	"action",
	"model",
	"startedAt",
	"endedAt",
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"reasoningTokens",
	"totalTokens",
	"cost",
	"usageReported",
	"reportedFields",
	"sourceCount",
	"summary",
	"error",
	"elapsedMs",
	"budget",
	"nextAction",
];
interface SpecialistSourceInput {
	path?: unknown;
	hash?: unknown;
	startLine?: unknown;
	endLine?: unknown;
	excerpt?: unknown;
}

// Compact specialist status; never copy its raw model/chain/tool transcript into the parent UI.
export function specialistView(run: Record<string, unknown>): Record<string, unknown> {
	const safe: Record<string, unknown> = Object.fromEntries(
		SPECIALIST_FIELDS.filter((k) => run[k] !== undefined).map((k) => {
			const value = run[k];
			return [k, typeof value === "string" ? value.slice(0, k === "summary" ? 500 : 300) : value];
		}),
	);
	// Progress patches carry open source refs; non-string paths are filtered out below.
	if (Array.isArray(run.sources))
		safe.sources = run.sources
			.slice(0, 6)
			.filter(
				(ref: SpecialistSourceInput): ref is SpecialistSourceInput & { path: string } =>
					typeof ref.path === "string",
			)
			.map((ref) => ({
				path: ref.path.slice(0, 512),
				hash: String(ref.hash || "").slice(0, 64),
				startLine: Number(ref.startLine) || 0,
				endLine: Number(ref.endLine) || 0,
				excerpt: String(ref.excerpt || "").slice(0, 280),
			}));
	return safe;
}
