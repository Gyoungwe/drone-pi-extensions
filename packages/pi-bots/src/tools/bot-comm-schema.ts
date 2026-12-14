import {
	artifactSchema,
	checkSchema,
	evidencePointerSchema,
	handoffCandidateSchema,
	handoffFindingSchema,
	handoffStepSchema,
} from "./handoff-schema.js";

const compactArtifactSchema = artifactSchema;

export const botSendParameters = {
	type: "object",
	properties: {
		to: { type: "string", minLength: 1 },
		type: { type: "string", enum: ["handoff", "question", "status"] },
		subject: { type: "string", minLength: 1 },
		summary: { type: "string", minLength: 1 },
		body: { type: "string", minLength: 1 },
		dispatchId: { type: "string" },
		childSessionId: { type: "string" },
		runId: { type: "string" },
		requestId: { type: "string" },
		artifacts: { type: "array", items: compactArtifactSchema },
	},
	required: ["to", "type", "subject", "summary", "body"],
	additionalProperties: false,
};

export const botReplyParameters = {
	type: "object",
	properties: {
		messageId: { type: "string" },
		requestId: { type: "string" },
		summary: { type: "string", minLength: 1 },
		body: { type: "string", minLength: 1 },
		artifacts: { type: "array", items: compactArtifactSchema },
	},
	required: ["summary", "body"],
	additionalProperties: false,
};

export const botReportParameters = {
	type: "object",
	properties: {
		outcome: { type: "string", enum: ["succeeded", "failed", "blocked"] },
		summary: { type: "string" },
		body: { type: "string" },
		verdict: { type: "string", enum: ["pass", "issue", "blocked"] },
		to: { type: "string" },
		artifacts: { type: "array", items: artifactSchema },
		checksRun: { type: "array", items: checkSchema },
		reportPath: { type: "string" },
		blockingReason: { type: "string" },
		openQuestions: { type: "array", items: { type: "string" } },
		nextAction: { type: "string" },
		evidence: { type: "array", items: evidencePointerSchema },
		findings: { type: "array", items: handoffFindingSchema },
		candidates: { type: "array", items: handoffCandidateSchema },
		reviewedFiles: { type: "array", items: { type: "string" } },
		steps: { type: "array", items: handoffStepSchema },
		expectedSteps: { type: "integer" },
		itemId: { type: "string" },
	},
	required: ["outcome", "summary"],
	additionalProperties: false,
};
