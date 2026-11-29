import type { KnowledgeBinding } from "./config.js";
import type { SessionIdentityContext } from "./extension-helpers.js";
import type { SpecialistBudget } from "./orchestration-policy.js";
import type { KnowledgeService } from "./service.js";
import type { SpecialistResult } from "./specialist-model-loop.js";

/** The parent hook context a specialist run reads; hosts may hand over wider contexts. */
export interface SpecialistRunContext extends SessionIdentityContext {
	cwd: string;
	signal?: AbortSignal;
	model?: unknown;
	isProjectTrusted?(): boolean;
}
/** The parent's current knowledge turn, as `getCurrent` returns it. */
export interface SpecialistTurn {
	binding: KnowledgeBinding;
	project: string;
	service: Pick<KnowledgeService, "prepare" | "read" | "search" | "evidenceReceipts" | "tickets">;
}
export interface SpecialistRunInput {
	task?: string;
	sourcePaths?: string[];
	sourceHashes?: string[];
	summary?: string;
	automatic?: boolean;
	targetPath?: string | null;
}
/** Pi's loaded command list; only skill entries with a source file are used. */
export interface SpecialistPi {
	getCommands?(): { source?: string; name: string; sourceInfo?: { path?: string } }[];
}
export type SpecialistUsageTotals = SpecialistResult["usage"];
export interface SpecialistPageBrief {
	path: string;
	hash: unknown;
	startLine: unknown;
	endLine: unknown;
	text: unknown;
	humanReview: unknown;
	truncated: unknown;
	missing: unknown;
}
export interface SpecialistRef {
	path: string;
	hash: string | null | undefined;
	startLine: number | undefined;
	endLine: number | undefined;
	excerpt: string;
	truncated: boolean | undefined;
}
export interface SpecialistSearchSummary {
	query: string | undefined;
	complete: boolean | undefined;
	coverage: string | undefined;
	count: number;
}
export interface SpecialistSkip {
	status: "skipped" | "waiting" | "cancelled";
	role: string;
	id?: undefined;
	reason: string;
	reasonCode: string;
	decision: string;
	nextAction: string;
}
export interface SpecialistFailure {
	status: "cancelled" | "failed";
	role: string;
	id: string;
	reason: string;
	reasonCode?: undefined;
	decision: "skip" | "run";
	nextAction: string;
}
export interface SpecialistCompletion extends SpecialistResult {
	status: "completed";
	role: string;
	id: string;
	skillName: string | null;
	refs: SpecialistRef[];
	search: SpecialistSearchSummary | null;
}
export type SpecialistOutcome = SpecialistSkip | SpecialistFailure | SpecialistCompletion;

export const SPECIALIST_PROFILES: Record<string, [string, string]> = {
	navigator: ["knowledge-navigator", "知识导航员"],
	evidence: ["knowledge-evidence-curator", "证据整理员"],
	wiki: ["knowledge-wiki-editor", "Wiki 修订员"],
	explainer: ["knowledge-explainer", "Show Me 讲解员"],
};
const USAGE_KEYS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"reasoningTokens",
	"totalTokens",
	"cost",
] as const;
type UsageKey = (typeof USAGE_KEYS)[number];
const isUsageKey = (key: string): key is UsageKey => USAGE_KEYS.some((usageKey) => usageKey === key);

export const derivedPresentationPath = (path: string) => /(?:^|\/)(?:Explainers|Runs)\//i.test(path);
export const briefPage = (page: Partial<Record<keyof SpecialistPageBrief, unknown>> & { path: string }) => ({
	path: page.path,
	hash: page.hash,
	startLine: page.startLine,
	endLine: page.endLine,
	text: page.text,
	humanReview: page.humanReview,
	truncated: page.truncated,
	missing: page.missing,
});
/** Fresh per owner, as each factory call built its own literal before T644. */
export const specialistReadSchema = () => ({
	type: "object",
	properties: {
		path: { type: "string", maxLength: 512 },
		start_line: { type: "integer", minimum: 1 },
		startLine: { type: "integer", minimum: 1, description: "Compatibility alias; prefer start_line" },
	},
	required: ["path"],
	additionalProperties: false,
});
export const specialistSearchSchema = () => ({
	type: "object",
	properties: { query: { type: "string", minLength: 1, maxLength: 1000 }, wiki_only: { type: "boolean" } },
	required: ["query"],
	additionalProperties: false,
});

/** Adds one provider usage report into the run's running totals (created on first report). */
export function accumulateUsage(
	total: SpecialistUsageTotals | null,
	usage: SpecialistUsageTotals,
): SpecialistUsageTotals {
	const next = total || {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
		cost: 0,
		reported: false,
		reportedFields: [],
	};
	for (const key of USAGE_KEYS) next[key] += usage[key] || 0;
	next.reported = next.reported || usage.reported;
	next.reportedFields = [...new Set([...(next.reportedFields || []), ...(usage.reportedFields || [])])];
	return next;
}

export function visibleUsage(usage: SpecialistUsageTotals | null | undefined): Record<string, unknown> {
	if (!usage) return {};
	const visible: Record<string, unknown> = {
		usageReported: usage.reported === true,
		reportedFields: usage.reportedFields || [],
	};
	for (const key of usage.reportedFields || []) if (isUsageKey(key)) visible[key] = usage[key];
	return visible;
}

export function compactSpecialistOutcome(result: SpecialistOutcome, budget: SpecialistBudget) {
	if (result.status !== "completed")
		return {
			role: result.role,
			status: result.status,
			reason: result.reason,
			reasonCode: result.reasonCode || result.reason,
			decision: result.decision || (result.status === "cancelled" ? "skip" : "run"),
			nextAction:
				result.status === "waiting" || result.decision === "ask-user"
					? "Start a new session or use human settings to reset/extend the specialist budget."
					: "Read sources or adjust the task before retrying.",
		};
	const done = result;
	return {
		role: done.role,
		status: done.status,
		decision: "run",
		summary: done.data.summary.slice(0, 1100),
		cautions: done.data.cautions,
		refs: done.refs.slice(0, 4).map((ref) => ({ ...ref, excerpt: ref.excerpt.slice(0, 280) })),
		search: done.search,
		usageReported: done.usage?.reported === true,
		elapsedMs: done.elapsedMs,
		budget: budget.snapshot,
		warning:
			"Unverified specialist handoff; this does NOT grant the parent evidence/read/search receipts. Read cited originals and complete native publication checks.",
	};
}
