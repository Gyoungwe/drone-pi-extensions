import { Type } from "@gyoungwe/node-runtime/schema";

const evidencePointerSchema = Type.Object(
	{
		path: Type.String({ minLength: 1, description: "Workspace-relative or absolute file path for evidence" }),
		lineStart: Type.Optional(Type.Integer({ minimum: 1, description: "Starting line number (1-based)" })),
		lineEnd: Type.Optional(Type.Integer({ minimum: 1, description: "Ending line number (1-based)" })),
		quote: Type.Optional(Type.String({ description: "Short verbatim excerpt supporting the claim" })),
		note: Type.Optional(Type.String({ description: "Brief note explaining why this evidence matters" })),
	},
	{ additionalProperties: true, description: "File-backed evidence pointer" },
);

const handoffFindingSchema = Type.Object(
	{
		message: Type.String({ minLength: 1, description: "Specific finding or issue description" }),
		evidence: Type.Optional(
			Type.Array(evidencePointerSchema, {
				description: "Evidence pointers supporting this finding (findings without evidence are dropped)",
			}),
		),
	},
	{ additionalProperties: true, description: "Evidence-backed finding" },
);

const handoffCandidateSchema = Type.Object(
	{
		id: Type.Optional(Type.String({ description: "Optional stable candidate identifier" })),
		kind: Type.Optional(Type.String({ description: "Candidate kind (e.g. note, patch, figure, dataset)" })),
		title: Type.String({ minLength: 1, description: "Short candidate title" }),
		summary: Type.String({ minLength: 1, description: "Concise summary of the candidate deliverable" }),
		payload: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), { description: "Optional structured payload" }),
		),
		evidence: Type.Optional(
			Type.Array(evidencePointerSchema, { description: "Optional evidence pointers for this candidate" }),
		),
	},
	{ additionalProperties: true, description: "Proposed candidate deliverable for parent review" },
);

const handoffStepSchema = Type.Object(
	{
		n: Type.Integer({ minimum: 1, description: "1-based step number" }),
		status: Type.Union([Type.Literal("done"), Type.Literal("skipped"), Type.Literal("blocked")], {
			description: "Step completion status",
		}),
		note: Type.Optional(Type.String({ description: "Optional brief note on step outcome" })),
	},
	{ additionalProperties: true, description: "Playbook step progress record" },
);

export const handoffReportParameters = Type.Object(
	{
		verdict: Type.Union([Type.Literal("pass"), Type.Literal("issue"), Type.Literal("blocked")], {
			description: "Overall handoff verdict: pass, issue, or blocked",
		}),
		summary: Type.String({ minLength: 1, description: "Concise summary of work done and conclusion" }),
		evidence: Type.Array(evidencePointerSchema, {
			minItems: 1,
			description: "Primary evidence pointers backing the handoff summary",
		}),
		findings: Type.Optional(
			Type.Array(handoffFindingSchema, { description: "Detailed findings, each linked to evidence" }),
		),
		candidates: Type.Optional(
			Type.Array(handoffCandidateSchema, { description: "Optional candidate deliverables for promotion" }),
		),
		reviewed_files: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				description: "Paths of files reviewed (hashed for review attestation)",
			}),
		),
		itemId: Type.Optional(Type.String({ description: "Associated work item ID, if any" })),
		steps: Type.Optional(
			Type.Array(handoffStepSchema, { description: "Optional step-by-step execution status" }),
		),
		expectedSteps: Type.Optional(
			Type.Integer({ minimum: 1, description: "Expected total number of playbook steps" }),
		),
	},
	{ additionalProperties: true },
);
