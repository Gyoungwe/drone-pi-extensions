import { TIDY_CATEGORIES } from "../core/kb-tidy-catalog.js";
import { CATEGORY_MANAGE_SPEC } from "./category-tools.js";

/**
 * Static definitions of the full entry's tools. Both entries import them: the full entry registers
 * them, the read-only entry runs them for the full entry through the session handle.
 */
export const TIDY_TOOL = "knowledge_tidy_plan";

/** Fresh schemas per registration, as each tool owned its own literal before T633. */
const claimSchema = () => ({
	type: "object",
	properties: {
		claim: { type: "string", maxLength: 1200 },
		subject: { type: "string", maxLength: 180 },
		predicate: { type: "string", maxLength: 180 },
		value: { type: "string", maxLength: 600 },
		organism: { type: "string", maxLength: 180 },
		tissue: { type: "string", maxLength: 180 },
		stage: { type: "string", maxLength: 180 },
		method: { type: "string", maxLength: 180 },
		direction: {
			type: "string",
			enum: ["increase", "decrease", "affirmed", "negated", "unknown"],
		},
		endpoint: { type: "string", maxLength: 180 },
		unit: { type: "string", maxLength: 180 },
		effect: { type: "number" },
		sourcePath: { type: "string", maxLength: 240 },
		sourceHash: { type: "string", minLength: 64, maxLength: 64 },
		location: { type: "string", maxLength: 120 },
		relation: { type: "string", enum: ["observation", "interpretation", "hypothesis"] },
	},
	required: ["claim", "subject", "predicate", "sourcePath", "sourceHash", "relation"],
});

const updateTopicParameters = () => ({
	type: "object",
	properties: {
		id: { type: "string" },
		title: { type: "string" },
		summary: { type: "string", maxLength: 4000 },
		aliases: { type: "array", items: { type: "string" }, maxItems: 12 },
		entities: { type: "array", items: { type: "string" }, maxItems: 24 },
		unresolvedQuestions: { type: "array", items: { type: "string" }, maxItems: 16 },
		claims: { type: "array", maxItems: 24, items: claimSchema() },
		expected_revision: { type: "integer", minimum: 0 },
	},
	required: ["id", "expected_revision"],
});

/** A fresh schema per tool, as each registration owned its own literal before T633. */
const sourcePaths = () => ({
	type: "array",
	description:
		"Vault-relative Markdown SOURCE notes read this turn, e.g. Library/Papers/source.md. Never results/*.pdf or URLs.",
	items: { type: "string" },
	minItems: 1,
	maxItems: 12,
});

export const UPDATE_TOPIC_SPEC = {
	name: "research_update_topic",
	label: "Obsidian · 更新主题记忆",
	description:
		"Update bounded topic metadata with an explicit expected revision. This never edits Vault notes or evidence.（更新知识库主题记忆）",
	parameters: updateTopicParameters(),
};

export const ARCHIVE_TOPIC_SPEC = {
	name: "research_archive_topic",
	label: "Obsidian · 归档主题记忆",
	description:
		"Archive a topic-memory record with an explicit expected revision. This never deletes or edits source notes.（归档知识库主题记忆）",
	parameters: {
		type: "object",
		properties: { id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 } },
		required: ["id", "expected_revision"],
	},
};

export const MAINTAIN_KNOWLEDGE_SPEC = {
	name: "research_maintain_knowledge",
	label: "Obsidian · 增量维护",
	description:
		"Explicit bounded maintenance: reconcile file metadata or refresh queued human navigation. Never calls a model or rewrites semantic Wiki content.（维护知识库索引与导航）",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["reconcile", "refresh-navigation"] },
			limit: { type: "integer", minimum: 1, maximum: 10 },
		},
		required: ["action"],
	},
};

export const DELEGATE_SPEC = {
	name: "research_delegate_knowledge",
	label: "Obsidian · 专用子智能体",
	description:
		"Delegate bounded knowledge work to an isolated navigator, evidence curator, Wiki editor, or Show Me explainer. No parent history or ambient skills are copied. Returns compact results only; publication/approval remains host-controlled.（委派专用知识库子智能体）",
	parameters: {
		type: "object",
		properties: {
			role: { type: "string", enum: ["navigator", "evidence", "wiki", "explainer"] },
			task: { type: "string", maxLength: 4000 },
			source_paths: { type: "array", items: { type: "string" }, maxItems: 6 },
			run_dir: { type: "string" },
			topic_id: { type: "string" },
			target_path: { type: "string" },
		},
		required: ["role", "task"],
	},
};

export const ARCHIVE_EXPLAINER_SPEC = {
	name: "research_archive_explainer",
	label: "Obsidian · 归档 Show Me 讲解",
	description:
		"Archive a generated HTML/Markdown explainer from the configured results directory into Library/Explainers plus a versioned attachment. Presentation layer only; source paths must be actual current-turn evidence reads and the explainer cannot support Wiki evidence.（归档图解讲解稿到知识库）",
	parameters: {
		type: "object",
		properties: {
			result_file: { type: "string" },
			topic_id: { type: "string" },
			title: { type: "string" },
			summary: { type: "string", maxLength: 4000 },
			source_paths: sourcePaths(),
		},
		required: ["result_file", "title", "source_paths"],
	},
};

export const PROPOSE_WIKI_SPEC = {
	name: "research_propose_wiki_update",
	label: "Obsidian · 更新 Wiki",
	description:
		"Write a Wiki update from actual read source_paths (Vault-relative .md notes). In automatic review mode a new page, or a page previously written by the agent, is written immediately (status=applied); a page with human edits, or strict review mode, stays pending until the user accepts it in Wiki review (pending text is not live knowledge). Do not retry a write just because a reminder remains.（提议写入或更新Wiki笔记）",
	parameters: {
		type: "object",
		properties: {
			path: {
				type: "string",
				description: "Target Wiki Markdown path, e.g. Wiki/topic.md; distinct from source_paths.",
			},
			title: { type: "string" },
			markdown: { type: "string", maxLength: 24000 },
			rationale: { type: "string", maxLength: 1000 },
			source_paths: sourcePaths(),
		},
		required: ["path", "title", "markdown", "rationale", "source_paths"],
	},
};

export const TIDY_PLAN_SPEC = {
	name: TIDY_TOOL,
	label: "Knowledge · tidy plan",
	description: [
		"Plan a tidy of the bound knowledge Vault from the health-check inventory: Obsidian frontmatter fields,",
		"encoding, link syntax, Logseq property blocks, optional formatting, and a move list for a batch move.",
		"Stages the plan in package-private state and returns its ID and per-category file counts; it never changes the Vault.",
		"The user reviews diffs and applies batches in the host; this tool cannot apply anything.（规划整理知识库笔记格式）",
	].join(" "),
	parameters: {
		type: "object",
		properties: {
			categories: { type: "array", items: { type: "string", enum: [...TIDY_CATEGORIES] }, minItems: 1 },
		},
		additionalProperties: false,
	},
};

export const WRITE_TOOL_SPECS = [
	UPDATE_TOPIC_SPEC,
	ARCHIVE_TOPIC_SPEC,
	MAINTAIN_KNOWLEDGE_SPEC,
	DELEGATE_SPEC,
	ARCHIVE_EXPLAINER_SPEC,
	PROPOSE_WIKI_SPEC,
	TIDY_PLAN_SPEC,
	CATEGORY_MANAGE_SPEC,
] as const;

export const REVIEW_COMMAND = {
	name: "obsidian-review",
	description: "Obsidian · 审核 Wiki 修改候选；`/obsidian-review undo [id]` 撤销已应用的修改",
} as const;
