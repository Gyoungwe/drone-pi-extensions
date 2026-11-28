// @ts-nocheck -- Pi tool payloads are untyped SDK data; split from internal-knowledge-extension (T633), which carried the same directive.
import { result } from "../core/extension-helpers.js";
import { runNavigationMaintenance } from "../core/maintenance.js";
import { requireTopicTurn, requireTurn, topicMemoryFor } from "./knowledge-interface-turn.js";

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

async function updateTopic(s, p, ctx) {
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

function updateTopicTool(s) {
	return {
		name: "research_update_topic",
		drone: { capabilities: ["research", "knowledge"], subagent: "exclude" },
		label: "Obsidian · 更新主题记忆",
		description:
			"Update bounded topic metadata with an explicit expected revision. This never edits Vault notes or evidence.",
		parameters: updateTopicParameters(),
		execute: async (_id, p, _s, _u, ctx) => updateTopic(s, p, ctx),
	};
}

function archiveTopicTool(s) {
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
		execute: async (_id, p, _s, _u, ctx) => {
			const c = await requireTopicTurn(s, ctx);
			if (!Number.isSafeInteger(p.expected_revision)) throw new Error("expected_revision is required");
			const updated = await topicMemoryFor(s, c).archive(p.id, p.expected_revision);
			if (s.activeTopic?.id === p.id) s.activeTopic = null;
			return result({ status: "archived", revision: updated.revision, id: p.id });
		},
	};
}

function maintainKnowledgeTool(s) {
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
		execute: async (_id, p, _s, _u, ctx) => {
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
export function registerTopicWriteTools(s) {
	s.api.registerTool(s.pi, updateTopicTool(s));
	s.api.registerTool(s.pi, archiveTopicTool(s));
	s.api.registerTool(s.pi, maintainKnowledgeTool(s));
}
