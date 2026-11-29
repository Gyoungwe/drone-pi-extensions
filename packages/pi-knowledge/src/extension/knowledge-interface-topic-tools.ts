import { result } from "../core/extension-helpers.js";
import { runNavigationMaintenance } from "../core/maintenance.js";
import type { KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context } from "./knowledge-interface-shared.js";
import { requireTopicTurn, requireTurn, topicMemoryFor } from "./knowledge-interface-turn.js";

/** Tool parameters as Pi validated them against the schemas below; topic-memory checks the rest. */
interface UpdateTopicParameters {
	id: string;
	expected_revision: number;
	title?: string;
	summary?: string;
	aliases?: string[];
	entities?: string[];
	unresolvedQuestions?: string[];
	// Not in the schema; forwarded as before so topic-memory decides.
	keyFindings?: unknown;
	claims?: Record<string, unknown>[];
}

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

async function updateTopic(s: Session, p: UpdateTopicParameters, ctx: Context) {
	const c = await requireTopicTurn(s, ctx);
	if (!Number.isSafeInteger(p.expected_revision)) throw new Error("expected_revision is required");
	const memory = topicMemoryFor(s, c);
	const { id, title, summary, aliases, entities, unresolvedQuestions, keyFindings, claims } = p;
	const updated = await memory.update(
		{ id, title, summary, aliases, entities, unresolvedQuestions, keyFindings, claims },
		p.expected_revision,
	);
	s.activeTopic = (await memory.get(p.id)).matches[0] || s.activeTopic;
	return result({ status: "updated", revision: updated.revision, topic: s.activeTopic });
}

function updateTopicTool(s: Session) {
	return {
		name: "research_update_topic",
		drone: { capabilities: ["research", "knowledge"], subagent: "exclude" },
		label: "Obsidian · 更新主题记忆",
		description:
			"Update bounded topic metadata with an explicit expected revision. This never edits Vault notes or evidence.",
		parameters: updateTopicParameters(),
		execute: async (_id: string, p: UpdateTopicParameters, _s: unknown, _u: unknown, ctx: Context) =>
			updateTopic(s, p, ctx),
	};
}

function archiveTopicTool(s: Session) {
	return {
		name: "research_archive_topic",
		drone: {
			capabilities: ["research", "knowledge"],
			subagent: "exclude",
			activity: { text: "正在归档主题记忆…", phase: "archive" },
		},
		label: "Obsidian · 归档主题记忆",
		description:
			"Archive a topic-memory record with an explicit expected revision. This never deletes or edits source notes.",
		parameters: {
			type: "object",
			properties: { id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 } },
			required: ["id", "expected_revision"],
		},
		execute: async (
			_id: string,
			p: { id: string; expected_revision: number },
			_s: unknown,
			_u: unknown,
			ctx: Context,
		) => {
			const c = await requireTopicTurn(s, ctx);
			if (!Number.isSafeInteger(p.expected_revision)) throw new Error("expected_revision is required");
			const updated = await topicMemoryFor(s, c).archive(p.id, p.expected_revision);
			if (s.activeTopic?.id === p.id) s.activeTopic = null;
			return result({ status: "archived", revision: updated.revision, id: p.id });
		},
	};
}

function maintainKnowledgeTool(s: Session) {
	return {
		name: "research_maintain_knowledge",
		drone: {
			capabilities: ["research", "knowledge"],
			subagent: "exclude",
			activity: { text: "正在维护知识库索引…", phase: "verification" },
		},
		label: "Obsidian · 增量维护",
		description:
			"Explicit bounded maintenance: reconcile file metadata or refresh queued human navigation. Never calls a model or rewrites semantic Wiki content.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["reconcile", "refresh-navigation"] },
				limit: { type: "integer", minimum: 1, maximum: 10 },
			},
			required: ["action"],
		},
		execute: async (
			_id: string,
			p: { action: "reconcile" | "refresh-navigation"; limit?: number },
			_s: unknown,
			_u: unknown,
			ctx: Context,
		) => {
			const c = requireTurn(s, ctx);
			return result(
				await s.api.withKnowledgeBinding(c.binding, async () =>
					p.action === "reconcile"
						? c.service.request("reconcile")
						: runNavigationMaintenance(c.service, c.project, p.limit || 3),
				),
			);
		},
	};
}

/** Topic-memory writes and explicit maintenance; registered only for writable sessions. */
export function registerTopicWriteTools(s: Session) {
	s.api.registerTool(s.pi, updateTopicTool(s));
	s.api.registerTool(s.pi, archiveTopicTool(s));
	s.api.registerTool(s.pi, maintainKnowledgeTool(s));
}
