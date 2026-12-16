import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import type { OperationRecord, PlanDb } from "./plan-db.js";
import { computeMonotonicTaint } from "./scheduler-ops.js";
import {
	evaluateModelSwitchMatrix,
	type ModelCapabilityDescriptor,
	type ModelSwitchMatrixDecision,
	type QuiescenceState,
	ShiftHandoverError,
	type ShiftHandoverErrorCode,
	type ShiftTaintInput,
} from "./shift-handover-matrix.js";
import { type ArtifactDigest, computeOperationId, type ResearchTicket } from "./ticket-schema.js";

export type { QuiescenceState, ShiftHandoverErrorCode, ShiftTaintInput };
export { ShiftHandoverError };
export const MAX_SHIFT_BRIEF_SUMMARY_CHARS = 1600;

export interface ShiftHandoverBrief {
	readonly briefId: string;
	readonly planId: string;
	readonly ticketId: string;
	readonly shiftGeneration: number;
	readonly fromModel: Pick<ModelCapabilityDescriptor, "provider" | "api" | "id">;
	readonly toModel: Pick<ModelCapabilityDescriptor, "provider" | "api" | "id">;
	readonly summary: string;
	readonly artifactManifest: readonly ArtifactDigest[];
	readonly completedTicketIds: readonly string[];
	readonly doNotRedoOperationIds: readonly string[];
	readonly tainted: boolean;
	readonly taintSources: readonly string[];
	readonly isolatedSiblingTicketsRedacted: number;
	readonly createdAt: string;
}

export interface ShiftHandoverRequest {
	readonly db: PlanDb;
	readonly planId: string;
	readonly ticketId: string;
	readonly fromModel: ModelCapabilityDescriptor;
	readonly toModel: ModelCapabilityDescriptor;
	readonly sessionState: QuiescenceState;
	readonly auditedSummary: string;
	readonly sessionTaint?: ShiftTaintInput;
	readonly now?: () => number;
}

export interface ShiftHandoverResult {
	readonly brief: ShiftHandoverBrief;
	readonly matrixDecision: ModelSwitchMatrixDecision;
	readonly shiftGeneration: number;
	readonly ticket: ResearchTicket;
}

export interface RegisterOperationInput {
	readonly planId: string;
	readonly ticketId: string;
	readonly planHash: string;
	readonly shiftGeneration?: number;
	readonly attemptId?: string;
	readonly now?: () => number;
}

export interface SafeInPlaceSetModelInput {
	readonly ticket: ResearchTicket;
	readonly fromModel: ModelCapabilityDescriptor;
	readonly toModel: ModelCapabilityDescriptor;
	readonly sessionState: QuiescenceState;
	readonly setModel: (
		m: ModelCapabilityDescriptor,
		opts: { readonly persist: false },
	) => Promise<boolean> | boolean;
	readonly allowInPlaceDowngrade?: boolean;
	readonly persist?: boolean;
	readonly depArtifacts?: readonly ArtifactDigest[];
}

export interface SafeInPlaceSetModelResult {
	readonly switched: true;
	readonly persist: false;
	readonly fromModel: ModelCapabilityDescriptor;
	readonly toModel: ModelCapabilityDescriptor;
	readonly matrixDecision: ModelSwitchMatrixDecision;
}

const IMAGE_ARTIFACT_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const VISUAL_PLOT_HINT_RE =
	/(?:umap|(?:^|[/\\_\s-])(?:qc[\s_-]?(?:plot|fig|chart|image|图)|heatmap|violin|dotplot)(?:$|[/\\._\s-]|图)|qc\s*图)/i;
const THINKING_TAG_RE =
	/<(?:thinking|redacted_thinking|antThinking|thought)\b[^>]*>[\s\S]*?(?:<\/(?:thinking|redacted_thinking|antThinking|thought)>|$)/gi;
const THINKING_JSON_RE =
	/["'](?:thinking|redacted_thinking)["']\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi;
const THOUGHT_SIG_RE =
	/["']?(?:thoughtSignature|thought_signature)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,}\]]+)/gi;

const isoNow = (now?: () => number): string => new Date(now ? now() : Date.now()).toISOString();

const throwDuplicateOp = (existing: OperationRecord): never => {
	throw new ShiftHandoverError(
		"DUPLICATE_OPERATION_ID",
		`Operation ${existing.operationId} for "${existing.ticketId}" is already ${existing.status}.`,
		{ operationId: existing.operationId, status: existing.status, shiftGeneration: existing.shiftGeneration },
	);
};

export function ticketRequiresVision(
	ticket: Pick<ResearchTicket, "kind" | "title" | "requiresVision" | "artifactDigests">,
	depArtifacts: readonly ArtifactDigest[] = [],
): boolean {
	if (ticket.requiresVision === true) return true;
	if (ticket.kind !== "blind_review") return false;
	if (VISUAL_PLOT_HINT_RE.test(ticket.title)) return true;
	return [...ticket.artifactDigests, ...depArtifacts].some((a) => {
		const p = a.path.trim();
		return IMAGE_ARTIFACT_EXT_RE.test(p) || VISUAL_PLOT_HINT_RE.test(p);
	});
}

export function assertVisionCapabilityForTicket(
	ticket: Pick<ResearchTicket, "ticketId" | "kind" | "title" | "requiresVision" | "artifactDigests">,
	targetModel: ModelCapabilityDescriptor,
	depArtifacts: readonly ArtifactDigest[] = [],
): void {
	if (!ticketRequiresVision(ticket, depArtifacts)) return;
	if (!Array.isArray(targetModel.input) || !targetModel.input.includes("image")) {
		throw new ShiftHandoverError(
			"VISION_CAPABILITY_REQUIRED",
			`Ticket "${ticket.ticketId}" requires vision, but "${targetModel.provider}/${targetModel.id}" lacks "image" input.`,
			{ ticketId: ticket.ticketId, targetModelId: targetModel.id, input: targetModel.input },
		);
	}
}

export function assertQuiescentSession(state: QuiescenceState): void {
	if (state?.isStreaming !== false)
		throw new ShiftHandoverError(
			"SESSION_NOT_QUIESCENT",
			"Refusing switch while streaming or state unknown.",
		);
	if (!Number.isInteger(state.pendingToolCalls) || state.pendingToolCalls !== 0) {
		throw new ShiftHandoverError("SESSION_NOT_QUIESCENT", `Pending tool calls: ${state.pendingToolCalls}.`);
	}
	if (
		state.inFlightOperationIds !== undefined &&
		(!Array.isArray(state.inFlightOperationIds) || state.inFlightOperationIds.length > 0)
	) {
		throw new ShiftHandoverError("SESSION_NOT_QUIESCENT", "In-flight operations block model switch.");
	}
}

export function assertOperationNotDuplicate(
	db: PlanDb,
	planId: string,
	ticketId: string,
	planHash: string,
): string {
	const opId = computeOperationId(ticketId, planHash);
	const existing = db.getOperation(planId, opId);
	if (existing) throwDuplicateOp(existing);
	return opId;
}

export function registerOperationId(db: PlanDb, input: RegisterOperationInput): OperationRecord {
	const nowIso = isoNow(input.now);
	const operationId = computeOperationId(input.ticketId, input.planHash);
	return db.transaction((tx) => {
		if (!tx.getPlan(input.planId)) throw new Error(`Plan not found: ${input.planId}`);
		const existing = tx.getOperation(input.planId, operationId);
		if (existing) throwDuplicateOp(existing);
		const record: OperationRecord = {
			operationId,
			planId: input.planId,
			ticketId: input.ticketId,
			planHash: input.planHash,
			status: "in_flight",
			shiftGeneration: input.shiftGeneration ?? 0,
			...(input.attemptId ? { attemptId: input.attemptId } : {}),
			createdAt: nowIso,
			updatedAt: nowIso,
		};
		tx.putOperation(record);
		return record;
	});
}

export function completeOperationId(
	db: PlanDb,
	planId: string,
	operationId: string,
	now?: () => number,
): OperationRecord {
	const nowIso = isoNow(now);
	return db.transaction((tx) => {
		const existing = tx.getOperation(planId, operationId);
		if (!existing) throw new Error(`Operation not found: ${planId}/${operationId}`);
		if (existing.status === "completed") return existing;
		const completed: OperationRecord = {
			...existing,
			status: "completed",
			updatedAt: nowIso,
			completedAt: nowIso,
		};
		tx.putOperation(completed);
		return completed;
	});
}

const sanitizeAuditedSummary = (raw: string): string =>
	(typeof raw === "string" ? raw : "")
		.replaceAll(THINKING_TAG_RE, "")
		.replaceAll(THINKING_JSON_RE, "")
		.replaceAll(THOUGHT_SIG_RE, "")
		.replaceAll(/\s+/g, " ")
		.trim()
		.slice(0, MAX_SHIFT_BRIEF_SUMMARY_CHARS);

function inheritMonotonicTaint(
	ticket: ResearchTicket,
	depTickets: readonly ResearchTicket[],
	sessionTaint?: ShiftTaintInput,
): { readonly tainted: boolean; readonly taintSources: string[] } {
	const base = computeMonotonicTaint(ticket, depTickets);
	const extra =
		sessionTaint?.taintSources
			?.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
			.map((s) => s.trim()) ?? [];
	const tainted = Boolean(base.tainted || sessionTaint?.tainted || extra.length > 0);
	if (tainted && sessionTaint?.requestedTainted === false) {
		throw new ShiftHandoverError(
			"TAINT_WASHING_FORBIDDEN",
			`Cannot clear taint on "${ticket.ticketId}" across shifts.`,
		);
	}
	return tainted
		? { tainted: true, taintSources: [...new Set([...base.taintSources, ...extra])].slice(0, 128) }
		: { tainted: false, taintSources: [] };
}

const isIsolatedSibling = (c: ResearchTicket, targetId: string): boolean =>
	c.ticketId !== targetId && c.blindVisibility === "isolated" && c.status !== "done";

function collectVisibleDepTickets(
	ticket: ResearchTicket,
	allTickets: readonly ResearchTicket[],
): ResearchTicket[] {
	const byId = new Map(allTickets.map((t) => [t.ticketId, t]));
	const depIds = new Set<string>([...ticket.deps, ...(ticket.parentTicketId ? [ticket.parentTicketId] : [])]);
	const out: ResearchTicket[] = [];
	for (const id of depIds) {
		const dep = byId.get(id);
		if (dep && !isIsolatedSibling(dep, ticket.ticketId)) out.push(dep);
	}
	return out;
}

export function executeShiftHandover(req: ShiftHandoverRequest): ShiftHandoverResult {
	assertQuiescentSession(req.sessionState);
	const nowIso = isoNow(req.now);
	const matrixDecision = evaluateModelSwitchMatrix(
		req.fromModel,
		req.toModel,
		req.sessionState.toolCallIds ?? [],
	);
	return req.db.transaction((tx) => {
		if (!tx.getPlan(req.planId)) throw new Error(`Plan not found: ${req.planId}`);
		const ticket = tx.getTicket(req.planId, req.ticketId);
		if (!ticket) throw new Error(`Ticket not found: ${req.planId}/${req.ticketId}`);
		const operations = tx.listOperations(req.planId);
		const inFlight = operations.filter((op) => op.ticketId === req.ticketId && op.status === "in_flight");
		if (inFlight.length > 0) {
			throw new ShiftHandoverError(
				"SESSION_NOT_QUIESCENT",
				`Ticket "${req.ticketId}" has in-flight operations.`,
				{
					inFlightOperationIds: inFlight.map((op) => op.operationId),
				},
			);
		}
		const allTickets = tx.listTickets(req.planId);
		const visibleDeps = collectVisibleDepTickets(ticket, allTickets);
		const depArtifacts = visibleDeps.flatMap((d) => d.artifactDigests);
		assertVisionCapabilityForTicket(ticket, req.toModel, depArtifacts);
		const taint = inheritMonotonicTaint(ticket, visibleDeps, req.sessionTaint);
		const shiftGeneration = (ticket.shiftGeneration ?? 0) + 1;
		const doNotRedo = new Set<string>(operations.map((op) => op.operationId));
		for (const t of allTickets) if (t.status === "done" && t.operationId) doNotRedo.add(t.operationId);
		const manifest = new Map<string, ArtifactDigest>();
		for (const d of [...depArtifacts, ...ticket.artifactDigests])
			manifest.set(`${d.path}\u0000${d.sha256}`, d);
		const briefId = `shift-${req.ticketId.slice(0, 80)}-g${shiftGeneration}-${sha256Hex(`${req.planId}:${req.ticketId}:${shiftGeneration}:${nowIso}`).slice(0, 12)}`;
		const brief: ShiftHandoverBrief = {
			briefId,
			planId: req.planId,
			ticketId: req.ticketId,
			shiftGeneration,
			fromModel: { provider: req.fromModel.provider, api: req.fromModel.api, id: req.fromModel.id },
			toModel: { provider: req.toModel.provider, api: req.toModel.api, id: req.toModel.id },
			summary: sanitizeAuditedSummary(req.auditedSummary),
			artifactManifest: [...manifest.values()],
			completedTicketIds: allTickets.filter((t) => t.status === "done").map((t) => t.ticketId),
			doNotRedoOperationIds: [...doNotRedo].sort(),
			tainted: taint.tainted,
			taintSources: taint.taintSources,
			isolatedSiblingTicketsRedacted: allTickets.filter((t) => isIsolatedSibling(t, req.ticketId)).length,
			createdAt: nowIso,
		};
		const updatedTicket: ResearchTicket = {
			...ticket,
			shiftGeneration,
			lastHandoverBriefId: briefId,
			...taint,
			updatedAt: nowIso,
		};
		tx.putTicket(updatedTicket);
		return { brief, matrixDecision, shiftGeneration, ticket: updatedTicket };
	});
}

export async function safeInPlaceSetModel(
	input: SafeInPlaceSetModelInput,
): Promise<SafeInPlaceSetModelResult> {
	const { fromModel, toModel } = input;
	if (input.persist === true)
		throw new ShiftHandoverError("SET_MODEL_PERSIST_FORBIDDEN", "persist: true is forbidden.");
	assertQuiescentSession(input.sessionState);
	assertVisionCapabilityForTicket(input.ticket, toModel, input.depArtifacts);
	const matrixDecision = evaluateModelSwitchMatrix(fromModel, toModel, input.sessionState.toolCallIds ?? []);
	if (matrixDecision.collisionReport.hasCollision) {
		throw new ShiftHandoverError(
			"TOOL_CALL_ID_COLLISION_REQUIRES_SHIFT_HANDOVER",
			`Detected ${matrixDecision.collisionReport.collisions.length} toolCallId collision(s) for ${toModel.api}.`,
			{ collisions: matrixDecision.collisionReport.collisions },
		);
	}
	if (
		!matrixDecision.inPlaceSetModelCertified ||
		(input.allowInPlaceDowngrade === false && fromModel.id !== toModel.id)
	) {
		throw new ShiftHandoverError(
			"IN_PLACE_SET_MODEL_NOT_CERTIFIED",
			`In-place setModel ${fromModel.api} -> ${toModel.api} is not certified; use Shift Handover.`,
			{ risks: matrixDecision.risks },
		);
	}
	let switched: boolean;
	try {
		switched = await input.setModel(toModel, { persist: false });
	} catch (error) {
		if (error instanceof ShiftHandoverError) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		throw new ShiftHandoverError("SET_MODEL_REJECTED", `Host setModel threw for "${toModel.id}": ${reason}`, {
			targetModelId: toModel.id,
			error: reason,
		});
	}
	if (switched !== true) {
		throw new ShiftHandoverError("SET_MODEL_REJECTED", `Host setModel returned false for "${toModel.id}".`);
	}
	return { switched: true, persist: false, fromModel, toModel, matrixDecision };
}
