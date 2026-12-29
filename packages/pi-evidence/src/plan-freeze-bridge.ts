import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PLANS_DIR, freezeAnalysisPlanToWorkspace } from "./freeze-plan.js";
import type { FrozenAnalysisPlan } from "./study-plan.js";

/** Versioned `pi.events` topic emitted by `pi-bots` `research_plan(action="confirm_freeze")`. */
export const PLAN_FREEZE_BRIDGE_TOPIC = "pi-bots:plan.freeze/v1" as const;

interface ParameterCardEntryLike {
	readonly name: string;
	readonly selectedValue: unknown;
	readonly diffReasonCode?: string;
	readonly excerpt?: { readonly sourcePath?: string };
}

interface ParameterCardLike {
	readonly cardId: string;
	readonly studyId: string;
	readonly domain?: string;
	readonly parameters: readonly ParameterCardEntryLike[];
	readonly approvedBy?: string;
}

interface PlanFreezeEventPayload {
	readonly v?: unknown;
	readonly planId?: unknown;
	readonly ticketId?: unknown;
	readonly approvedBy?: unknown;
	readonly card?: unknown;
	readonly reply?: (result: Promise<PlanFreezeBridgeReply>) => void;
}

export type PlanFreezeBridgeReply =
	| {
			readonly ok: true;
			readonly planId: string;
			readonly path: string;
			readonly planPath: string;
			readonly sha256: string;
			readonly planSha256: string;
			readonly plan: FrozenAnalysisPlan;
	  }
	| { readonly ok: false; readonly error: string };

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]{1,128}$/u;

function isSafePathSlug(value: string): boolean {
	const trimmed = value.trim();
	return (
		SAFE_SLUG_RE.test(trimmed) &&
		trimmed !== "." &&
		trimmed !== ".." &&
		!trimmed.endsWith(".") &&
		!trimmed.includes("..")
	);
}

function parseParameterCard(raw: unknown): ParameterCardLike | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.cardId !== "string" || !rec.cardId.trim()) return null;
	if (typeof rec.studyId !== "string" || !rec.studyId.trim()) return null;
	if (!Array.isArray(rec.parameters) || rec.parameters.length === 0) return null;
	const parameters: ParameterCardEntryLike[] = [];
	for (const item of rec.parameters) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return null;
		const entry = item as Record<string, unknown>;
		if (typeof entry.name !== "string" || !entry.name.trim()) return null;
		const excerpt =
			entry.excerpt && typeof entry.excerpt === "object" && !Array.isArray(entry.excerpt)
				? {
						sourcePath:
							typeof (entry.excerpt as Record<string, unknown>).sourcePath === "string"
								? String((entry.excerpt as Record<string, unknown>).sourcePath)
								: undefined,
					}
				: undefined;
		parameters.push({
			name: entry.name,
			selectedValue: entry.selectedValue,
			...(typeof entry.diffReasonCode === "string" ? { diffReasonCode: entry.diffReasonCode } : {}),
			...(excerpt ? { excerpt } : {}),
		});
	}
	return {
		cardId: rec.cardId,
		studyId: rec.studyId,
		...(typeof rec.domain === "string" ? { domain: rec.domain } : {}),
		parameters,
		...(typeof rec.approvedBy === "string" ? { approvedBy: rec.approvedBy } : {}),
	};
}

function toStudyPlanPayload(
	card: ParameterCardLike,
	planId: string,
	ticketId: string,
	approvedBy: string,
): Record<string, unknown> {
	const domain = typeof card.domain === "string" && card.domain.trim() ? card.domain.trim() : "general";
	const paramLines = card.parameters.map((entry) => {
		const reason = entry.diffReasonCode ? ` (${entry.diffReasonCode})` : "";
		return `${entry.name}=${JSON.stringify(entry.selectedValue)}${reason}`.slice(0, 500);
	});
	const criteria = card.parameters.map((entry) => {
		const src = entry.excerpt?.sourcePath ?? "parameter-card";
		return `${entry.name} @ ${src}`.slice(0, 500);
	});
	return {
		studyId: card.studyId.trim(),
		hypothesisId: (ticketId || planId || card.cardId).slice(0, 128),
		methodId: `${domain}:${card.cardId.trim()}`.slice(0, 128),
		groups: ["parameter_card"],
		sampleSizePerGroup: 1,
		controls: [`card:${card.cardId.trim()}`, ...(approvedBy ? [`approvedBy:${approvedBy}`] : [])],
		statisticalTests: paramLines,
		multipleTestingCorrection: (approvedBy ? `human-approved:${approvedBy}` : "parameter-card-freeze").slice(
			0,
			128,
		),
		acceptanceCriteria: criteria,
	};
}

async function persistFrozenPlanFromEvent(
	payload: PlanFreezeEventPayload,
	sessionCtx: ExtensionContext | undefined,
): Promise<PlanFreezeBridgeReply> {
	if (!sessionCtx || typeof sessionCtx.isProjectTrusted !== "function" || !sessionCtx.isProjectTrusted()) {
		return {
			ok: false,
			error:
				"Workspace is untrusted or session trust context is unavailable. Trust this workspace before freezing an analysis plan to disk.",
		};
	}
	const cwd = typeof sessionCtx.cwd === "string" && sessionCtx.cwd.trim().length > 0 ? sessionCtx.cwd : "";
	if (!cwd) {
		return {
			ok: false,
			error: "Trusted workspace directory is unavailable for freezing an analysis plan to disk.",
		};
	}
	const card = parseParameterCard(payload.card);
	if (!card) {
		return { ok: false, error: "Invalid parameter card payload on pi-bots:plan.freeze/v1." };
	}
	const studySlug = card.studyId.trim();
	const cardSlug = card.cardId.trim();
	if (!isSafePathSlug(studySlug) || !isSafePathSlug(cardSlug)) {
		return {
			ok: false,
			error: "Unsafe studyId or cardId rejected on pi-bots:plan.freeze/v1 (path traversal not allowed).",
		};
	}
	const planId =
		typeof payload.planId === "string" && payload.planId.trim() ? payload.planId.trim() : studySlug;
	const ticketId = typeof payload.ticketId === "string" ? payload.ticketId.trim() : "";
	const approvedBy =
		typeof payload.approvedBy === "string" && payload.approvedBy.trim()
			? payload.approvedBy.trim()
			: (card.approvedBy?.trim() ?? "");
	const outputPath = join(DEFAULT_PLANS_DIR, studySlug, `${cardSlug}.frozen.json`);
	try {
		const frozen = await freezeAnalysisPlanToWorkspace(
			{ outputPath, plan: toStudyPlanPayload(card, planId, ticketId, approvedBy) },
			cwd,
		);
		return {
			ok: true,
			planId,
			path: frozen.planPath,
			planPath: frozen.planPath,
			sha256: frozen.planSha256,
			planSha256: frozen.planSha256,
			plan: frozen.plan,
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function registerPlanFreezeBridge(pi: ExtensionAPI): void {
	const state: { ctx?: ExtensionContext } = {};
	const updateCtx = (_event: unknown, ctx: ExtensionContext) => {
		state.ctx = ctx;
	};
	pi.on?.("session_start", updateCtx);
	pi.on?.("before_agent_start", updateCtx);
	const off = pi.events?.on?.(PLAN_FREEZE_BRIDGE_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		const payload = raw as PlanFreezeEventPayload;
		if (payload.v !== 1 || typeof payload.reply !== "function") return;
		payload.reply(persistFrozenPlanFromEvent(payload, state.ctx));
	});
	pi.on?.("session_shutdown", () => {
		state.ctx = undefined;
		off?.();
	});
}
