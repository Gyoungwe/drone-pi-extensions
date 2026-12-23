import { ENDPOINT_APIS } from "./shift-handover-matrix.js";

export const SWARM_MEMBER_STATUSES = [
	"working",
	"waiting",
	"idle",
	"needs_review",
	"done",
	"failed",
	"stopped",
] as const;
export type ResearchSwarmMemberStatus = (typeof SWARM_MEMBER_STATUSES)[number];

export const SWARM_BOARD_POST_KINDS = [
	"brief",
	"progress",
	"handoff",
	"review",
	"question",
	"decision",
	"system",
] as const;
export type ResearchSwarmBoardPostKind = (typeof SWARM_BOARD_POST_KINDS)[number];

export const SWARM_BOARD_ACTIONS = ["spawn_member", "update_member", "post_board", "read_board"] as const;
export type SwarmBoardAction = (typeof SWARM_BOARD_ACTIONS)[number];

export const RESEARCH_PLAN_ACTIONS = [
	"create",
	"status",
	"claim",
	"submit_param_card",
	"confirm_freeze",
	"submit_artifact",
	"ask_question",
	"submit_review",
	"resolve_blocker",
	"recover",
	"shift_handover",
	...SWARM_BOARD_ACTIONS,
] as const;
export type ResearchPlanAction = (typeof RESEARCH_PLAN_ACTIONS)[number];

const SHA256_PATTERN = "^[a-fA-F0-9]{64}$";
const SAFE_SLUG_PATTERN = "^[A-Za-z0-9._-]{1,128}$";
const IDENT_TOKEN_PATTERN = "^[A-Za-z0-9_.:/-]{1,64}$";
const GENE_SYMBOL_PATTERN = "^[A-Za-z0-9_.-]{1,64}$";
const SINGLE_LINE_RATIONALE_PATTERN = "^[^\\r\\n]{1,240}$";

export const ARTIFACT_DIGEST_JSON_SCHEMA = {
	type: "object",
	required: ["path", "sha256"],
	additionalProperties: false,
	properties: {
		path: { type: "string", minLength: 1, maxLength: 1024, description: "Workspace-relative artifact path." },
		sha256: {
			type: "string",
			pattern: SHA256_PATTERN,
			description: "64-hex SHA-256 digest of the artifact.",
		},
	},
} as const;

export const RESEARCH_TICKET_INPUT_JSON_SCHEMA = {
	type: "object",
	required: ["ticketId", "kind", "title"],
	additionalProperties: false,
	properties: {
		ticketId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description: "Unique ticket identifier within the plan (e.g. 'T1-lit-search').",
		},
		kind: {
			type: "string",
			enum: ["task", "blind_review", "question", "param_card", "blocker"],
			description: "Ticket kind.",
		},
		title: {
			type: "string",
			minLength: 1,
			maxLength: 240,
			description: "Concise human-readable ticket title.",
		},
		deps: {
			type: "array",
			items: { type: "string", minLength: 1, maxLength: 128 },
			maxItems: 128,
			description: "Upstream ticketIds that must complete before this ticket becomes ready.",
		},
		botId: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description: "Optional assigned static bot or ephemeral memberId.",
		},
		summary: {
			type: "string",
			maxLength: 512,
			description: "Optional short scope or deliverable summary.",
		},
		blindVisibility: {
			type: "string",
			enum: ["isolated", "revealed"],
			description: "Visibility mode (blind_review defaults to isolated).",
		},
		maxReworkRounds: {
			type: "integer",
			minimum: 0,
			description: "Max rework rounds before escalating to a blocker (default 2).",
		},
		requiresVision: {
			type: "boolean",
			description: "True if executing this ticket requires an image-capable model.",
		},
		tainted: {
			type: "boolean",
			description: "True if this ticket starts with untrusted external provenance.",
		},
		taintSources: {
			type: "array",
			items: { type: "string", minLength: 1, maxLength: 256 },
			maxItems: 128,
		},
		allowTainted: {
			type: "boolean",
			description:
				"Allow tainted workers to claim/auto-settle this task ticket directly while preserving monotonic taint.",
		},
	},
} as const;

const PARAMETER_VALUE_JSON_SCHEMA = {
	anyOf: [
		{ type: "number" },
		{ type: "boolean" },
		{ type: "string", pattern: IDENT_TOKEN_PATTERN },
		{ type: "array", items: { type: "string", pattern: GENE_SYMBOL_PATTERN }, maxItems: 5000 },
	],
} as const;

export const PARAMETER_CARD_JSON_SCHEMA = {
	type: "object",
	required: ["cardId", "studyId", "domain", "parameters"],
	additionalProperties: false,
	properties: {
		cardId: { type: "string", pattern: SAFE_SLUG_PATTERN },
		studyId: { type: "string", pattern: SAFE_SLUG_PATTERN },
		domain: {
			type: "string",
			enum: ["scrna", "bulk_rna", "genomics", "proteomics", "imaging", "general"],
		},
		parameters: {
			type: "array",
			minItems: 1,
			maxItems: 200,
			items: {
				type: "object",
				required: ["name", "paperValue", "selectedValue", "diffReasonCode", "excerpt"],
				additionalProperties: false,
				properties: {
					name: { type: "string", pattern: GENE_SYMBOL_PATTERN },
					paperValue: PARAMETER_VALUE_JSON_SCHEMA,
					localConventionValue: PARAMETER_VALUE_JSON_SCHEMA,
					selectedValue: PARAMETER_VALUE_JSON_SCHEMA,
					diffReasonCode: {
						type: "string",
						enum: [
							"match",
							"paper_override",
							"local_convention",
							"qc_adjustment",
							"species_adaptation",
							"hardware_limit",
						],
					},
					diffRationale: { type: "string", pattern: SINGLE_LINE_RATIONALE_PATTERN },
					excerpt: {
						type: "object",
						required: ["sourcePath"],
						additionalProperties: false,
						properties: {
							sourcePath: { type: "string", minLength: 1, maxLength: 512 },
							page: { type: "integer", minimum: 1 },
							lineStart: { type: "integer", minimum: 1 },
							lineEnd: { type: "integer", minimum: 1 },
							sourceSha256: { type: "string", pattern: SHA256_PATTERN },
						},
					},
				},
			},
		},
		approvedBy: { type: "string", minLength: 1, maxLength: 128 },
		approvedAt: { type: "string", minLength: 1, maxLength: 64 },
	},
} as const;

const MODEL_DESCRIPTOR_JSON_SCHEMA = {
	type: "object",
	required: ["provider", "api", "id", "input"],
	additionalProperties: false,
	properties: {
		provider: { type: "string", minLength: 1 },
		api: { type: "string", enum: [...ENDPOINT_APIS] },
		id: { type: "string", minLength: 1 },
		family: { type: "string" },
		input: { type: "array", items: { type: "string" } },
	},
} as const;

const SESSION_STATE_JSON_SCHEMA = {
	type: "object",
	required: ["isStreaming", "pendingToolCalls"],
	additionalProperties: false,
	properties: {
		isStreaming: { type: "boolean" },
		pendingToolCalls: { type: "integer", minimum: 0 },
		inFlightOperationIds: { type: "array", items: { type: "string" } },
		toolCallIds: { type: "array", items: { type: "string" } },
	},
} as const;

export const RESEARCH_PLAN_PARAMETERS = {
	type: "object",
	properties: {
		action: { type: "string", enum: [...RESEARCH_PLAN_ACTIONS] },
		planId: { type: "string" },
		swarmId: { type: "string" },
		title: { type: "string" },
		rootBudgetLimit: {
			type: "number",
			minimum: 0,
			description:
				"Token budget ceiling for the plan (0 = unlimited; typical 120000+). Do NOT pass abstract percentage/score like 100.",
		},
		tickets: {
			type: "array",
			description: "DAG ticket definitions for action=create (each requires ticketId, kind, title).",
			items: RESEARCH_TICKET_INPUT_JSON_SCHEMA,
		},
		ticketId: { type: "string" },
		viewerId: { type: "string" },
		claimerId: { type: "string" },
		attemptId: { type: "string" },
		reserveBudget: {
			type: "number",
			minimum: 0,
			description: "Estimated token reservation for this ticket claim (in tokens, 0 = none).",
		},
		budgetReserved: { type: "number", minimum: 0 },
		budgetActual: { type: "number", minimum: 0 },
		card: PARAMETER_CARD_JSON_SCHEMA,
		approvedBy: { type: "string" },
		artifacts: {
			type: "array",
			description: "Artifact digest manifest entries ({ path, sha256 }).",
			items: ARTIFACT_DIGEST_JSON_SCHEMA,
		},
		summary: { type: "string" },
		autoCreateBlindReview: { type: "boolean" },
		reviewerBotId: { type: "string" },
		reviewerId: { type: "string" },
		verdict: { type: "string", enum: ["approve", "request_changes"] },
		decision: { type: "string", enum: ["resume", "cancel"] },
		fromModel: MODEL_DESCRIPTOR_JSON_SCHEMA,
		toModel: MODEL_DESCRIPTOR_JSON_SCHEMA,
		sessionState: SESSION_STATE_JSON_SCHEMA,
		auditedSummary: { type: "string" },
		requestedTainted: { type: "boolean" },
		memberId: { type: "string" },
		displayName: { type: "string" },
		roleSummary: { type: "string" },
		brief: { type: "string" },
		ephemeral: { type: "boolean" },
		presetBotId: { type: "string" },
		status: { type: "string", enum: [...SWARM_MEMBER_STATUSES] },
		capabilities: {
			type: "object",
			properties: { exec: { type: "boolean" }, egress: { type: "boolean" } },
			additionalProperties: false,
		},
		model: { type: "string" },
		currentTicketId: { type: "string" },
		childSessionId: { type: "string" },
		authorId: { type: "string" },
		authorName: { type: "string" },
		targetIds: { type: "array", items: { type: "string" } },
		kind: { type: "string", enum: [...SWARM_BOARD_POST_KINDS] },
		text: { type: "string" },
		isolated: { type: "boolean" },
		sinceSeq: { type: "integer", minimum: 0 },
		limit: { type: "integer", minimum: 1, maximum: 500 },
	},
	required: ["action", "planId"],
	additionalProperties: false,
} as const;
