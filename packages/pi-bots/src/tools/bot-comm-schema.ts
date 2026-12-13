import { Type } from "@gyoungwe/node-runtime/schema";
import { artifactSchema, checkSchema } from "./handoff-schema.js";

const evidencePointerSchema = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		lineStart: Type.Optional(Type.Integer({ minimum: 1 })),
		lineEnd: Type.Optional(Type.Integer({ minimum: 1 })),
		quote: Type.Optional(Type.String()),
		note: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);

const findingSchema = Type.Object(
	{
		message: Type.String({ minLength: 1 }),
		evidence: Type.Optional(Type.Array(evidencePointerSchema)),
	},
	{ additionalProperties: true },
);

const stepSchema = Type.Object(
	{
		n: Type.Integer({ minimum: 1 }),
		status: Type.Union([Type.Literal("done"), Type.Literal("skipped"), Type.Literal("blocked")]),
		note: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);

export const botSendParameters = Type.Object(
	{
		to: Type.String({
			minLength: 1,
			description: "Target peer bot ID or live child bot dispatchId/sessionId/runId",
		}),
		type: Type.Union([Type.Literal("handoff"), Type.Literal("question"), Type.Literal("status")], {
			description: "Message kind: handoff, question, or status",
		}),
		subject: Type.String({ minLength: 1, description: "Short subject line for the message" }),
		summary: Type.String({
			minLength: 1,
			description: "Single-line summary (<=140 chars, no newlines) for compact receipt rendering",
		}),
		body: Type.String({ minLength: 1, description: "Detailed message body or follow-up instructions" }),
		dispatchId: Type.Optional(Type.String({ minLength: 1, description: "Target live child dispatchId" })),
		childSessionId: Type.Optional(Type.String({ minLength: 1, description: "Target live child sessionId" })),
		runId: Type.Optional(Type.String({ minLength: 1, description: "Target live child runId" })),
		requestId: Type.Optional(Type.String({ minLength: 1, description: "Optional request correlation ID" })),
		artifacts: Type.Optional(Type.Array(artifactSchema)),
	},
	{ additionalProperties: false },
);

export const botReplyParameters = Type.Object(
	{
		messageId: Type.Optional(
			Type.String({ minLength: 1, description: "ID of the message being replied to" }),
		),
		requestId: Type.Optional(
			Type.String({ minLength: 1, description: "Request ID of the question/handoff being replied to" }),
		),
		summary: Type.String({
			minLength: 1,
			description: "Single-line reply summary (<=140 chars, no newlines)",
		}),
		body: Type.String({ minLength: 1, description: "Detailed reply content" }),
		artifacts: Type.Optional(Type.Array(artifactSchema)),
	},
	{ additionalProperties: false },
);

export const botReportParameters = Type.Object(
	{
		outcome: Type.Union([Type.Literal("succeeded"), Type.Literal("failed"), Type.Literal("blocked")], {
			description: "Required execution outcome: succeeded, failed, or blocked",
		}),
		summary: Type.String({
			minLength: 1,
			description: "Single-line completion or stage summary (<=140 chars, no newlines)",
		}),
		body: Type.Optional(Type.String({ description: "Optional detailed report body" })),
		verdict: Type.Optional(
			Type.Union([Type.Literal("pass"), Type.Literal("issue"), Type.Literal("blocked")], {
				description: "Optional verdict (defaults from outcome)",
			}),
		),
		to: Type.Optional(Type.String({ minLength: 1, description: "Optional recipient bot ID" })),
		artifacts: Type.Optional(Type.Array(artifactSchema)),
		checksRun: Type.Optional(Type.Array(checkSchema)),
		reportPath: Type.Optional(Type.String({ minLength: 1 })),
		blockingReason: Type.Optional(Type.String()),
		openQuestions: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		nextAction: Type.Optional(Type.String()),
		evidence: Type.Optional(Type.Array(evidencePointerSchema)),
		findings: Type.Optional(Type.Array(findingSchema)),
		reviewedFiles: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		steps: Type.Optional(Type.Array(stepSchema)),
		expectedSteps: Type.Optional(Type.Integer({ minimum: 1 })),
		itemId: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
