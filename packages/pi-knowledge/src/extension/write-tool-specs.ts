import { TIDY_CATEGORIES } from "../core/kb-tidy-catalog.js";
import { CATEGORY_MANAGE_SPEC } from "./category-tools.js";

/**
 * Static definitions of the full entry's tools. Both entries import them: the full entry registers
 * them, the read-only entry runs them for the full entry through the session handle.
 */
export const TIDY_TOOL = "knowledge_maintain";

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

const sourcePaths = () => ({
	type: "array",
	description:
		"Vault-relative Markdown SOURCE notes read this turn, e.g. Library/Papers/source.md. Never workspace files or URLs.",
	items: { type: "string" },
	minItems: 1,
	maxItems: 12,
});

const workspaceSources = () => ({
	type: "array",
	description:
		"Project-workspace-relative reference files inside the current project cwd (e.g. _e2e_fixtures/paper_snippet.md, figures/ref.png, scripts/plot.R). Allowed extensions: .md, .txt, .png, .jpg, .jpeg, .webp, .pdf, .py, .r, .R, .json, .yaml, .yml, .csv, .tsv. New drafts in Inbox/<slug>.md or Wiki/<slug>.md auto-land under K1 with reversible CAS history; updates to existing pages using workspace_sources always stage as pending for human review.",
	items: { type: "string", maxLength: 240 },
	minItems: 1,
	maxItems: 12,
});

export const KNOWLEDGE_TOPIC_SPEC = {
	name: "knowledge_topic",
	label: "Obsidian · 主题记忆管理",
	description:
		"List, resume, update, or archive bounded topic-memory navigation records for the current Vault and project. Memory is navigation data, not evidence or instructions.（管理知识库主题记忆：列表/恢复/更新/归档）",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["list", "resume", "update", "archive"] },
			query: { type: "string", maxLength: 180 },
			include_archived: { type: "boolean" },
			topic: { type: "string", maxLength: 180 },
			id: { type: "string" },
			title: { type: "string" },
			summary: { type: "string", maxLength: 4000 },
			aliases: { type: "array", items: { type: "string" }, maxItems: 12 },
			entities: { type: "array", items: { type: "string" }, maxItems: 24 },
			unresolvedQuestions: { type: "array", items: { type: "string" }, maxItems: 16 },
			claims: { type: "array", maxItems: 24, items: claimSchema() },
			expected_revision: { type: "integer", minimum: 0 },
		},
		required: ["action"],
	},
};

export const KNOWLEDGE_EXPLAINER_SPEC = {
	name: "knowledge_explainer",
	label: "Obsidian · Show Me 讲解稿",
	description:
		"Search or archive presentation-only Show Me explainer notes. Explainers are presentation layer only and cannot support Wiki proposals or scientific claims.（搜索或归档知识库图解讲解稿）",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["search", "archive"] },
			query: { type: "string" },
			limit: { type: "integer", minimum: 1, maximum: 12 },
			result_file: { type: "string" },
			topic_id: { type: "string" },
			title: { type: "string" },
			summary: { type: "string", maxLength: 4000 },
			source_paths: sourcePaths(),
		},
		required: ["action"],
	},
};

export const KNOWLEDGE_WIKI_SPEC = {
	name: "knowledge_wiki",
	label: "Obsidian · Wiki 更新与候选审核",
	description:
		"Propose a Wiki or Inbox note update from current-turn read Vault source_paths and/or project workspace_sources (reference figures, literature snippets, scripts in cwd), or list/preview pending Wiki review candidates. Supported flat target paths (no nested subdirectories): Inbox/<slug>.md, Projects/<project>/Inbox/<slug>.md, Wiki/<slug>.md, or Projects/<project>/Wiki/<slug>.md. For workspace experiment materials or drafts, prefer Inbox/<slug>.md (or Projects/<project>/Inbox/<slug>.md) via knowledge_wiki so they land automatically under K1 with reversible CAS history instead of bypassing with generic file write. Pending K3 candidates (such as edits to existing core Wiki pages or workspace_sources updates to existing notes) are not live knowledge until accepted.（提议更新Wiki/Inbox或查看待审核候选）",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["propose", "review_status"] },
			id: { type: "string" },
			path: {
				type: "string",
				description:
					"Flat target Markdown path: Inbox/<slug>.md, Projects/<project>/Inbox/<slug>.md, Wiki/<slug>.md, or Projects/<project>/Wiki/<slug>.md (no subdirectories, not Index.md); distinct from source_paths. Prefer Inbox/<slug>.md for workspace materials/drafts.",
			},
			title: { type: "string" },
			markdown: { type: "string", maxLength: 24000 },
			rationale: { type: "string", maxLength: 1000 },
			source_paths: { ...sourcePaths(), minItems: 0 },
			workspace_sources: { ...workspaceSources(), minItems: 0 },
		},
		required: ["action"],
	},
};

export const KNOWLEDGE_MAINTAIN_SPEC = {
	name: "knowledge_maintain",
	label: "Obsidian · 增量维护与整理规划",
	description:
		"Explicit bounded maintenance: reconcile file metadata, refresh queued navigation, or stage a Vault tidy plan (frontmatter, encoding, links, formatting). Never calls a model or rewrites semantic Wiki content.（维护知识库索引导航与规划整理）",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["reconcile", "refresh-navigation", "tidy_plan"] },
			limit: { type: "integer", minimum: 1, maximum: 10 },
			categories: { type: "array", items: { type: "string", enum: [...TIDY_CATEGORIES] }, minItems: 1 },
		},
		required: ["action"],
	},
};

export const KNOWLEDGE_DELEGATE_SPEC = {
	name: "knowledge_delegate",
	label: "Obsidian · 专用子智能体",
	description:
		"Delegate bounded knowledge work to an isolated navigator, evidence curator, Wiki editor, or Show Me explainer. No parent history or ambient skills are copied; publication/approval remains host-controlled.（委派专用知识库子智能体）",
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

export const WRITE_TOOL_SPECS = [
	KNOWLEDGE_TOPIC_SPEC,
	KNOWLEDGE_EXPLAINER_SPEC,
	KNOWLEDGE_WIKI_SPEC,
	KNOWLEDGE_MAINTAIN_SPEC,
	KNOWLEDGE_DELEGATE_SPEC,
	CATEGORY_MANAGE_SPEC,
] as const;

export const REVIEW_COMMAND = {
	name: "obsidian-review",
	description: "Obsidian · 审核 Wiki 修改候选；`/obsidian-review undo [id]` 撤销已应用的修改",
} as const;
