import type { ClassifierQuestion } from "@earendil-works/pi-ai";

/**
 * Every question the host may put to the decision model, in one place.
 * Callers ask by id; they cannot compose a question or add a field to send.
 */

export type DecisionKind = "bool" | "choice" | "score";
export type DecisionValue = boolean | string | number;
/** Caller-side values a fallback may read. Never sent. */
export type DecisionDefaults = Readonly<Record<string, string>>;

export interface DecisionQuestionSpec {
	readonly kind: DecisionKind;
	/** Who asks and why; documentation only. */
	readonly purpose: string;
	/** Sub-questions sent together in one request; all of them have `kind`. */
	readonly questions: Readonly<Record<string, ClassifierQuestion>>;
	/** The only fields that may leave the machine, each with its maximum length in characters. */
	readonly egress: Readonly<Record<string, number>>;
	/** Minimum confidence for every answer; anything below falls back as a whole. */
	readonly threshold: number;
	/** Deterministic answers used when the model is off, fails or is unsure; never looser than the host's rule without the model. */
	readonly fallback: (defaults: DecisionDefaults) => Readonly<Record<string, DecisionValue>>;
}

function riskQuestion(instructions: string, yes: string): ClassifierQuestion {
	return {
		type: "bool",
		instructions,
		criteria: { true: yes, false: "No; the command has no such effect" },
	};
}

const TOOL_RISK: DecisionQuestionSpec = {
	kind: "bool",
	purpose:
		"Connection probe and transport fixture only (decision-point testConnection). The permission-gate landing that asked the user on a yes was retired in T727.",
	questions: {
		deletesFiles: riskQuestion(
			"Will running this command delete, truncate or overwrite existing files or directories?",
			"Yes; files may be deleted or overwritten",
		),
		changesRemote: riskQuestion(
			"Will running this command change state on a remote machine or service (push, deploy, upload, remote write)?",
			"Yes; remote state changes",
		),
		usesBilledCompute: riskQuestion(
			"Will running this command start or consume billed compute time (cloud jobs, clusters, paid APIs)?",
			"Yes; billed compute is used",
		),
		irreversible: riskQuestion(
			"Is the effect of this command hard or impossible to undo?",
			"Yes; it cannot easily be undone",
		),
	},
	egress: { toolName: 64, command: 2000 },
	threshold: 0.8,
	// Unsure or failing means "risky": the call is asked, never silently allowed.
	fallback: () => ({ deletesFiles: true, changesRemote: true, usesBilledCompute: true, irreversible: true }),
};

/**
 * Main bot delegation: the bots and playbooks a request may be handed to. A fixed set, so callers
 * cannot compose options; the landing only suggests a route that is dispatchable right now.
 */
export const DISPATCH_ROUTES = {
	"literature/literature-quick-check": { botId: "literature", playbook: "literature-quick-check" },
	"literature/literature-close-reading": { botId: "literature", playbook: "literature-close-reading" },
	"literature/literature-systematic-review": {
		botId: "literature",
		playbook: "literature-systematic-review",
	},
	"knowledge/knowledge-search-check": { botId: "knowledge", playbook: "knowledge-search-check" },
	"knowledge/knowledge-wiki-proposal": { botId: "knowledge", playbook: "knowledge-wiki-proposal" },
	"knowledge/knowledge-explainer": { botId: "knowledge", playbook: "knowledge-explainer" },
	"analysis/differential-expression": { botId: "analysis", playbook: "differential-expression" },
	"analysis/evidence-flywheel": { botId: "analysis", playbook: "evidence-flywheel" },
	"review/result-review": { botId: "review", playbook: "result-review" },
} as const satisfies Record<string, { botId: string; playbook: string }>;
export type DispatchRoute = keyof typeof DISPATCH_ROUTES;
/** The "do not delegate" answer; also the fallback (no suggestion, as without the model). */
export const NO_DISPATCH = "none";

const BOT_DISPATCH: DecisionQuestionSpec = {
	kind: "choice",
	purpose:
		"Main bot: which bot's playbook a user request should be handed to, if any; only shown to the main bot as a suggestion",
	questions: {
		route: {
			type: "choice",
			instructions:
				"Decide whether the user's request should be handed to one of the candidate bot playbooks, and to which one. Only choose a candidate that is listed as available.",
			criteria: {
				[NO_DISPATCH]: "No delegation: the main bot answers or handles it itself",
				"literature/literature-quick-check":
					"The literature bot's quick-check playbook: checking one claim or question against cited sources",
				"literature/literature-close-reading":
					"The literature bot's close-reading playbook: reading one paper closely, with a candidate research note",
				"literature/literature-systematic-review":
					"The literature bot's systematic-review playbook: searching and screening literature into a candidate list",
				"knowledge/knowledge-search-check":
					"The knowledge bot's search-and-check playbook: checking an answer or claim against the knowledge base",
				"knowledge/knowledge-wiki-proposal":
					"The knowledge bot's Wiki proposal playbook: drafting Wiki changes for the user to approve",
				"knowledge/knowledge-explainer":
					"The knowledge bot's explainer playbook: drafting an explanation grounded in the knowledge base",
				"analysis/differential-expression":
					"The analysis bot's differential-expression playbook: a two-group differential expression analysis on registered count data",
				"analysis/evidence-flywheel":
					"The analysis bot's evidence-flywheel playbook: reproducible computational analysis (genomics, phylogenetics, VCF, CRISPR, or derived tables) with frozen plan and evidence capture",
				"review/result-review":
					"The review bot's result-review playbook: checking analysis result files before they are delivered",
			},
		},
	},
	egress: { request: 1000, candidates: 2400 },
	threshold: 0.7,
	fallback: () => ({ route: NO_DISPATCH }),
};

/** Routine screening: a score below this is not run (the score and this threshold go into the dispatch log). */
export const ROUTINE_RUN_MIN_SCORE = 0.4;

const ROUTINE_SCREENING: DecisionQuestionSpec = {
	kind: "score",
	purpose:
		"Host dispatcher: is a scheduled routine worth running and pushing now; a low score skips this run",
	questions: {
		worth: {
			type: "score",
			instructions:
				"Score whether this scheduled routine is worth running now and pushing its results to the user.",
			criteria: ["not worth running", "unclear", "worth running"],
		},
	},
	egress: { bot: 64, routine: 80, goal: 400 },
	threshold: 0.6,
	// Fallback = the rule without the model: run as scheduled.
	fallback: () => ({ worth: 1 }),
};

function boolQuestion(instructions: string, yes: string, no = "No"): ClassifierQuestion {
	return {
		type: "bool",
		instructions,
		criteria: { true: yes, false: no },
	};
}

export const RECALL_RERANK_MAX_CANDIDATES = 12;

const RECALL_GATE: DecisionQuestionSpec = {
	kind: "bool",
	purpose:
		"Harness pre-turn (concurrent with bot-dispatch): decide whether vault knowledge, session/memory recall, or temporal recall should be fetched",
	questions: {
		needVault: boolQuestion(
			"Does this user request likely benefit from searching the local research knowledge vault (pi-knowledge notes/wiki)?",
			"Yes; local knowledge vault notes are likely relevant",
			"No; vault search is unnecessary",
		),
		needSessionRecall: boolQuestion(
			"Does this user request refer to prior conversation context, durable project rules, or MEMORY.md history?",
			"Yes; session or MEMORY.md recall is likely helpful",
			"No; session or memory recall is unnecessary",
		),
		needTemporal: boolQuestion(
			"Does this user request ask about recent/previous experiment conclusions, timelines, or what happened last time?",
			"Yes; temporal retrieval of recent conclusions is needed",
			"No; temporal retrieval is unnecessary",
		),
	},
	egress: { request: 1000, projectTags: 300, hasVault: 5 },
	threshold: 0.7,
	fallback: () => ({ needVault: false, needSessionRecall: false, needTemporal: false }),
};

function buildRerankQuestions(): Record<string, ClassifierQuestion> {
	const entries: [string, ClassifierQuestion][] = [];
	for (let i = 0; i < RECALL_RERANK_MAX_CANDIDATES; i += 1) {
		entries.push([
			`c${i}`,
			boolQuestion(
				`Is candidate c${i} directly relevant to answering the user's request? Answer false if c${i} is absent.`,
				`Yes; candidate c${i} is highly relevant`,
				`No; candidate c${i} is irrelevant or absent`,
			),
		]);
	}
	return Object.fromEntries(entries);
}

const RECALL_RERANK_FALLBACK = Object.freeze(
	Object.fromEntries(Array.from({ length: RECALL_RERANK_MAX_CANDIDATES }, (_, i) => [`c${i}`, false])),
);

const RECALL_RERANK: DecisionQuestionSpec = {
	kind: "bool",
	purpose:
		"Harness pre-turn rerank: batch-judge up to 12 coarse recall candidate summaries so only Top-3 relevant items enter context",
	questions: buildRerankQuestions(),
	egress: { request: 600, candidates: 2800 },
	threshold: 0.65,
	fallback: () => ({ ...RECALL_RERANK_FALLBACK }),
};

const MEMORY_WRITE_GATE: DecisionQuestionSpec = {
	kind: "bool",
	purpose:
		"Harness post-turn async gate (agent_end): decide whether this turn produced durable rules/conclusions worth proposing for MEMORY.md or Vault",
	questions: {
		worthMemory: boolQuestion(
			"Did this turn establish a reusable project rule, workflow preference, key conclusion, or pitfall worth saving to MEMORY.md?",
			"Yes; worth proposing a MEMORY.md note",
			"No; ephemeral turn not worth saving to MEMORY.md",
		),
		worthVault: boolQuestion(
			"Did this turn synthesize verified domain knowledge, protocol findings, or literature notes worth proposing as a knowledge vault card?",
			"Yes; worth proposing a knowledge vault candidate",
			"No; not worth creating a vault candidate card",
		),
	},
	egress: { userSummary: 400, assistantSummary: 600, toolsUsed: 200 },
	threshold: 0.75,
	fallback: () => ({ worthMemory: false, worthVault: false }),
};

export const DECISION_QUESTIONS = {
	"catalog-classify.v1": {
		kind: "choice",
		purpose: "Classify a capability by domain",
		questions: {
			domain: {
				type: "choice",
				instructions: "Which domain best describes this capability?",
				criteria: {
					"single-cell-omics": "单细胞与转录组",
					genomics: "基因组与序列进化",
					"chem-protein-drug": "蛋白、化学与药物",
					"stats-ml": "统计与机器学习",
					"imaging-medical": "影像与医学",
					"physics-geo-materials": "物理、地理与材料",
					"data-compute": "数据与算力管线",
					"figures-presentation": "绘图与展示",
					"literature-web": "文献与联网检索",
					"bio-databases": "生物数据库",
					"writing-review": "写作与审稿",
					"research-planning": "研究规划",
					"lab-engineering": "实验平台与工程",
					"knowledge-base": "知识库",
					"external-apps": "外部应用与 MCP",
				},
			},
		},
		egress: { kind: 32, name: 128, description: 600 },
		threshold: 0.6,
		fallback: () => ({ domain: "unknown" }),
	} as DecisionQuestionSpec,
	"tool-risk.v1": TOOL_RISK,
	"bot-dispatch.v1": BOT_DISPATCH,
	"routine-screening.v1": ROUTINE_SCREENING,
	"recall-gate.v1": RECALL_GATE,
	"recall-rerank.v1": RECALL_RERANK,
	"memory-write-gate.v1": MEMORY_WRITE_GATE,
} as const satisfies Record<string, DecisionQuestionSpec>;

export type DecisionQuestionId = keyof typeof DECISION_QUESTIONS;

export function isDecisionQuestionId(id: string): id is DecisionQuestionId {
	return Object.hasOwn(DECISION_QUESTIONS, id);
}
