const compactArtifactSchema = {
	type: "object",
	properties: {
		path: { type: "string", minLength: 1 },
		kind: { type: "string" },
		summary: { type: "string" },
	},
	required: ["path"],
	additionalProperties: false,
} as const;

const compactCheckSchema = {
	type: "object",
	properties: {
		name: { type: "string", minLength: 1 },
		status: { type: "string", enum: ["passed", "failed", "skipped"] },
		summary: { type: "string" },
	},
	required: ["name", "status"],
	additionalProperties: false,
} as const;

const compactEvidenceSchema = {
	type: "object",
	properties: {
		path: { type: "string", minLength: 1 },
		lineStart: { type: "integer", minimum: 1 },
		lineEnd: { type: "integer", minimum: 1 },
		quote: { type: "string" },
		note: { type: "string" },
	},
	required: ["path"],
} as const;

const compactFindingSchema = {
	type: "object",
	properties: {
		message: { type: "string", minLength: 1 },
		severity: { type: "string", enum: ["info", "minor", "warning", "major", "error", "critical"] },
		evidence: { type: "array", items: { type: "object" } },
	},
	required: ["message"],
} as const;

const compactCandidateSchema = {
	type: "object",
	properties: {
		id: { type: "string" },
		kind: { type: "string" },
		title: { type: "string", minLength: 1 },
		summary: { type: "string", minLength: 1 },
		payload: { type: "object" },
		evidence: { type: "array", items: { type: "object" } },
	},
	required: ["title", "summary"],
} as const;

const compactStepSchema = {
	type: "object",
	properties: {
		n: { type: "integer", minimum: 1 },
		status: { type: "string", enum: ["done", "skipped", "blocked"] },
		note: { type: "string" },
	},
	required: ["n", "status"],
} as const;

const compactNullComparisonSchema = {
	type: "object",
	properties: {
		method: { type: "string", minLength: 1 },
		permutations: { type: "integer", minimum: 0 },
		passed: { type: "boolean" },
		mdeSummary: { type: "string" },
		note: { type: "string" },
	},
	required: ["method", "permutations", "passed"],
	additionalProperties: false,
} as const;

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
		artifacts: { type: "array", items: compactArtifactSchema },
		checksRun: { type: "array", items: compactCheckSchema },
		reportPath: { type: "string" },
		blockingReason: { type: "string" },
		openQuestions: { type: "array", items: { type: "string" } },
		nextAction: { type: "string" },
		evidence: { type: "array", items: compactEvidenceSchema },
		findings: { type: "array", items: compactFindingSchema },
		candidates: { type: "array", items: compactCandidateSchema },
		reviewedFiles: { type: "array", items: { type: "string" } },
		steps: { type: "array", items: compactStepSchema },
		expectedSteps: { type: "integer" },
		itemId: { type: "string" },
		scientificVerdict: {
			type: "string",
			enum: ["signal_detected", "no_signal_detected", "not_tested", "not_applicable"],
		},
		independentUnit: { type: "string", minLength: 1 },
		nullComparison: compactNullComparisonSchema,
		testsExaminedCount: { type: "integer", minimum: 0 },
	},
	required: ["outcome", "summary"],
	additionalProperties: false,
};
