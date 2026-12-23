import { digestJson, isSha256, sha256Hex } from "@gyoungwe/node-runtime/digest";
import { Check, type Static, Type } from "@gyoungwe/node-runtime/schema";

export const DEFAULT_MAX_REWORK_ROUNDS = 2;

const SHA256_RE = "^[a-fA-F0-9]{64}$";
const SAFE_SLUG_RE = "^[A-Za-z0-9._-]{1,128}$";
const IDENT_TOKEN_RE = "^[A-Za-z0-9_.:/-]{1,64}$";
const GENE_SYMBOL_RE = "^[A-Za-z0-9_.-]{1,64}$";
const SINGLE_LINE_RATIONALE_RE = "^[^\\r\\n]{1,240}$";
const RESERVED_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const idStr = Type.String({ minLength: 1, maxLength: 128 });
const shaStr = Type.String({ pattern: SHA256_RE });
const tsStr = Type.String({ minLength: 1, maxLength: 64 });

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return false;
}

function isSafeSlugId(value: string): boolean {
	return value !== "." && value !== ".." && !value.endsWith(".");
}

export const TicketKindSchema = Type.Union([
	Type.Literal("task"),
	Type.Literal("blind_review"),
	Type.Literal("question"),
	Type.Literal("param_card"),
	Type.Literal("blocker"),
]);
export type TicketKind = Static<typeof TicketKindSchema>;

export const TicketStatusSchema = Type.Union([
	Type.Literal("pending"),
	Type.Literal("ready"),
	Type.Literal("claimed"),
	Type.Literal("running"),
	Type.Literal("parked"),
	Type.Literal("done"),
	Type.Literal("blocked"),
	Type.Literal("invalidated"),
	Type.Literal("failed"),
]);
export type TicketStatus = Static<typeof TicketStatusSchema>;

export const BlindVisibilitySchema = Type.Union([Type.Literal("isolated"), Type.Literal("revealed")]);
export type BlindVisibility = Static<typeof BlindVisibilitySchema>;

export const PlanStatusSchema = Type.Union([
	Type.Literal("active"),
	Type.Literal("paused"),
	Type.Literal("completed"),
	Type.Literal("failed"),
	Type.Literal("cancelled"),
]);
export type PlanStatus = Static<typeof PlanStatusSchema>;

export const ArtifactDigestSchema = Type.Object(
	{ path: Type.String({ minLength: 1, maxLength: 1024 }), sha256: shaStr },
	{ additionalProperties: false },
);
export type ArtifactDigest = Static<typeof ArtifactDigestSchema>;

/** CaMeL-style strongly typed parameter value: numbers, booleans, compact enum tokens, or gene lists only. */
export const ParameterValueSchema = Type.Union([
	Type.Number(),
	Type.Boolean(),
	Type.String({ pattern: IDENT_TOKEN_RE }),
	Type.Array(Type.String({ pattern: GENE_SYMBOL_RE }), { maxItems: 5000 }),
]);
export type ParameterValue = Static<typeof ParameterValueSchema>;

export const ParameterExcerptPointerSchema = Type.Object(
	{
		sourcePath: Type.String({ minLength: 1, maxLength: 512 }),
		page: Type.Optional(Type.Integer({ minimum: 1 })),
		lineStart: Type.Optional(Type.Integer({ minimum: 1 })),
		lineEnd: Type.Optional(Type.Integer({ minimum: 1 })),
		sourceSha256: Type.Optional(Type.String({ pattern: SHA256_RE })),
	},
	{ additionalProperties: false },
);
export type ParameterExcerptPointer = Static<typeof ParameterExcerptPointerSchema>;

export const ParameterDiffReasonSchema = Type.Union([
	Type.Literal("match"),
	Type.Literal("paper_override"),
	Type.Literal("local_convention"),
	Type.Literal("qc_adjustment"),
	Type.Literal("species_adaptation"),
	Type.Literal("hardware_limit"),
]);
export type ParameterDiffReason = Static<typeof ParameterDiffReasonSchema>;

export const ParameterEntrySchema = Type.Object(
	{
		name: Type.String({ pattern: GENE_SYMBOL_RE }),
		paperValue: ParameterValueSchema,
		localConventionValue: Type.Optional(ParameterValueSchema),
		selectedValue: ParameterValueSchema,
		diffReasonCode: ParameterDiffReasonSchema,
		diffRationale: Type.Optional(Type.String({ pattern: SINGLE_LINE_RATIONALE_RE })),
		excerpt: ParameterExcerptPointerSchema,
	},
	{ additionalProperties: false },
);
export type ParameterEntry = Static<typeof ParameterEntrySchema>;

export const ParameterCardSchema = Type.Object(
	{
		cardId: Type.String({ pattern: SAFE_SLUG_RE }),
		studyId: Type.String({ pattern: SAFE_SLUG_RE }),
		domain: Type.Union([
			Type.Literal("scrna"),
			Type.Literal("bulk_rna"),
			Type.Literal("genomics"),
			Type.Literal("proteomics"),
			Type.Literal("imaging"),
			Type.Literal("general"),
		]),
		parameters: Type.Array(ParameterEntrySchema, { minItems: 1, maxItems: 200 }),
		approvedBy: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		approvedAt: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	},
	{ additionalProperties: false },
);
export type ParameterCard = Static<typeof ParameterCardSchema>;

/** Untainted frozen parameter carrier bridging TypeBox ParameterCard and pi-evidence FreezeAnalysisPlanResult. */
export const FrozenParameterCarrierSchema = Type.Object(
	{
		planId: Type.String({ minLength: 1, maxLength: 128 }),
		planPath: Type.String({ minLength: 1, maxLength: 1024 }),
		planSha256: Type.String({ pattern: SHA256_RE }),
		cardId: Type.String({ minLength: 1, maxLength: 128 }),
		cardSha256: Type.String({ pattern: SHA256_RE }),
		typedParameters: Type.Record(Type.String({ pattern: GENE_SYMBOL_RE }), ParameterValueSchema, {
			additionalProperties: false,
		}),
		tainted: Type.Literal(false),
		taintSources: Type.Array(Type.String(), { maxItems: 0 }),
	},
	{ additionalProperties: false },
);
export type FrozenParameterCarrier = Static<typeof FrozenParameterCarrierSchema>;

export interface FreezePlanLinkInput {
	readonly planId?: string;
	readonly planPath: string;
	readonly planSha256: string;
	readonly plan?: { readonly studyId?: string };
}

export const ResearchTicketSchema = Type.Object(
	{
		ticketId: idStr,
		planId: idStr,
		kind: TicketKindSchema,
		status: TicketStatusSchema,
		title: Type.String({ minLength: 1, maxLength: 240 }),
		botId: Type.Optional(idStr),
		deps: Type.Array(idStr, { maxItems: 128 }),
		artifactDigests: Type.Array(ArtifactDigestSchema, { maxItems: 512 }),
		reworkRound: Type.Integer({ minimum: 0 }),
		maxReworkRounds: Type.Integer({ minimum: 0 }),
		blindVisibility: BlindVisibilitySchema,
		tainted: Type.Boolean(),
		taintSources: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 128 }),
		allowTainted: Type.Optional(Type.Boolean()),
		budgetReserved: Type.Optional(Type.Number({ minimum: 0 })),
		operationId: Type.Optional(idStr),
		requiresVision: Type.Optional(Type.Boolean()),
		shiftGeneration: Type.Optional(Type.Integer({ minimum: 0 })),
		lastHandoverBriefId: Type.Optional(idStr),
		claimedBy: Type.Optional(idStr),
		attemptId: Type.Optional(idStr),
		parentTicketId: Type.Optional(idStr),
		summary: Type.Optional(Type.String({ maxLength: 512 })),
		pendingParamCard: Type.Optional(ParameterCardSchema),
		frozenPlanRef: Type.Optional(FrozenParameterCarrierSchema),
		createdAt: tsStr,
		updatedAt: tsStr,
	},
	{ additionalProperties: false },
);
export type ResearchTicket = Static<typeof ResearchTicketSchema>;

export const ResearchPlanSchema = Type.Object(
	{
		planId: idStr,
		swarmId: idStr,
		title: Type.String({ minLength: 1, maxLength: 240 }),
		projectDir: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
		planHash: shaStr,
		status: PlanStatusSchema,
		rootBudgetLimit: Type.Number({ minimum: 0 }),
		rootBudgetUsed: Type.Number({ minimum: 0 }),
		rootBudgetReserved: Type.Optional(Type.Number({ minimum: 0 })),
		createdAt: tsStr,
		updatedAt: tsStr,
	},
	{ additionalProperties: false },
);
export type ResearchPlan = Static<typeof ResearchPlanSchema>;

export const ALLOWED_TICKET_TRANSITIONS: Readonly<Record<TicketStatus, readonly TicketStatus[]>> = {
	pending: ["ready", "blocked", "invalidated", "failed"],
	ready: ["claimed", "blocked", "invalidated", "failed"],
	claimed: ["running", "ready", "parked", "blocked", "invalidated", "failed"],
	running: ["done", "parked", "blocked", "invalidated", "failed"],
	parked: ["ready", "claimed", "running", "blocked", "invalidated", "failed"],
	done: ["invalidated"],
	blocked: ["ready", "invalidated", "failed"],
	invalidated: ["pending", "ready", "blocked", "failed"],
	failed: ["ready", "invalidated"],
};

export function canTransitionTicketStatus(from: TicketStatus, to: TicketStatus): boolean {
	return ALLOWED_TICKET_TRANSITIONS[from].includes(to);
}

export function assertTicketTransition(from: TicketStatus, to: TicketStatus, ticketId?: string): void {
	if (!canTransitionTicketStatus(from, to)) {
		const prefix = ticketId ? `Ticket ${ticketId}: ` : "";
		throw new Error(`${prefix}illegal status transition ${from} -> ${to}`);
	}
}

export function computePlanHash(
	tickets: readonly Pick<ResearchTicket, "ticketId" | "kind" | "deps">[],
): string {
	const normalized = [...tickets]
		.map((t) => ({ ticketId: t.ticketId, kind: t.kind, deps: [...t.deps].sort() }))
		.sort((a, b) => a.ticketId.localeCompare(b.ticketId));
	return digestJson(normalized);
}

export function computeOperationId(ticketId: string, planHash: string): string {
	if (!ticketId.trim()) throw new Error("ticketId is required to compute operationId");
	if (!isSha256(planHash)) throw new Error("planHash must be a valid sha256 hex digest");
	return sha256Hex(`${ticketId}:${planHash}`);
}

export interface DagValidationResult {
	readonly ok: boolean;
	readonly order?: string[];
	readonly error?: string;
}

export function validateTicketDag(
	tickets: readonly Pick<ResearchTicket, "ticketId" | "deps">[],
): DagValidationResult {
	const byId = new Map<string, readonly string[]>();
	for (const t of tickets) {
		if (byId.has(t.ticketId)) return { ok: false, error: `Duplicate ticketId in DAG: ${t.ticketId}` };
		byId.set(t.ticketId, t.deps);
	}
	const inDegree = new Map<string, number>([...byId.keys()].map((id) => [id, 0]));
	const dependents = new Map<string, string[]>([...byId.keys()].map((id) => [id, []]));
	for (const [id, deps] of byId) {
		for (const dep of deps) {
			if (dep === id) return { ok: false, error: `Self-dependency detected on ticket ${id}` };
			if (!byId.has(dep)) return { ok: false, error: `Ticket ${id} depends on unknown ticket ${dep}` };
			inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
			dependents.get(dep)?.push(id);
		}
	}
	const queue = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
	const order: string[] = [];
	while (queue.length > 0) {
		const current = queue.shift();
		if (!current) break;
		order.push(current);
		for (const next of dependents.get(current) ?? []) {
			const remaining = (inDegree.get(next) ?? 0) - 1;
			inDegree.set(next, remaining);
			if (remaining === 0) queue.push(next);
		}
	}
	if (order.length !== byId.size) {
		const stuck = [...inDegree.entries()].filter(([, deg]) => deg > 0).map(([id]) => id);
		return { ok: false, error: `Cycle detected in ticket DAG involving: ${stuck.join(", ")}` };
	}
	return { ok: true, order };
}

function isFiniteParamValue(value: ParameterValue): boolean {
	return typeof value !== "number" || Number.isFinite(value);
}

export function validateParameterCard(
	input: unknown,
): { readonly ok: true; readonly card: ParameterCard } | { readonly ok: false; readonly error: string } {
	if (!Check(ParameterCardSchema, input)) {
		return { ok: false, error: "ParameterCard failed strict TypeBox validation" };
	}
	if (!isSafeSlugId(input.cardId) || !isSafeSlugId(input.studyId)) {
		return { ok: false, error: "ParameterCard cardId/studyId must not be relative path segments" };
	}
	if (input.approvedBy && hasControlChars(input.approvedBy)) {
		return { ok: false, error: "ParameterCard approvedBy contains control characters" };
	}
	const names = new Set<string>();
	for (const entry of input.parameters) {
		if (RESERVED_PARAM_KEYS.has(entry.name)) {
			return { ok: false, error: `Reserved parameter name rejected: ${entry.name}` };
		}
		if (names.has(entry.name)) return { ok: false, error: `Duplicate parameter: ${entry.name}` };
		names.add(entry.name);
		if (
			!isFiniteParamValue(entry.paperValue) ||
			!isFiniteParamValue(entry.selectedValue) ||
			(entry.localConventionValue !== undefined && !isFiniteParamValue(entry.localConventionValue))
		) {
			return { ok: false, error: `Non-finite numeric parameter value: ${entry.name}` };
		}
		if (entry.diffRationale && hasControlChars(entry.diffRationale)) {
			return { ok: false, error: `Parameter diffRationale contains control characters: ${entry.name}` };
		}
		if (hasControlChars(entry.excerpt.sourcePath)) {
			return { ok: false, error: `Parameter excerpt sourcePath contains control characters: ${entry.name}` };
		}
		if (
			entry.excerpt.lineStart !== undefined &&
			entry.excerpt.lineEnd !== undefined &&
			entry.excerpt.lineEnd < entry.excerpt.lineStart
		) {
			return { ok: false, error: `Invalid excerpt line range for parameter: ${entry.name}` };
		}
	}
	return { ok: true, card: input };
}

export function buildUntaintedFrozenCarrier(
	cardInput: unknown,
	freezeResult: FreezePlanLinkInput,
): FrozenParameterCarrier {
	const validated = validateParameterCard(cardInput);
	if (!validated.ok) throw new Error(validated.error);
	const planId = (freezeResult.planId ?? freezeResult.plan?.studyId ?? "").trim();
	const planPath = freezeResult.planPath.trim();
	if (!planId || !planPath || hasControlChars(planId) || hasControlChars(planPath)) {
		throw new Error("Valid single-line planId and planPath are required");
	}
	if (!isSha256(freezeResult.planSha256)) throw new Error("planSha256 must be a valid sha256 digest");
	const typedParameters = Object.fromEntries(
		validated.card.parameters.map((entry) => [entry.name, entry.selectedValue]),
	);
	const carrier: FrozenParameterCarrier = {
		planId,
		planPath,
		planSha256: freezeResult.planSha256,
		cardId: validated.card.cardId,
		cardSha256: digestJson(validated.card),
		typedParameters,
		tainted: false,
		taintSources: [],
	};
	if (!Check(FrozenParameterCarrierSchema, carrier)) throw new Error("FrozenParameterCarrier invalid");
	return carrier;
}

export function isBlindReviewVisibleTo(
	ticket: Pick<ResearchTicket, "kind" | "blindVisibility" | "claimedBy">,
	viewerId: string,
): boolean {
	if (ticket.kind !== "blind_review" || ticket.blindVisibility === "revealed") return true;
	return ticket.claimedBy !== undefined && ticket.claimedBy === viewerId;
}
