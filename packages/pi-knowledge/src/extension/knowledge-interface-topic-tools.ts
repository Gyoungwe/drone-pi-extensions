import { result } from "../core/extension-helpers.js";
import { listTopics, resumeTopic } from "./knowledge-interface-read-tools.js";
import type { KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context } from "./knowledge-interface-shared.js";
import { ensureTurn, requireTopicTurn, topicMemoryFor } from "./knowledge-interface-turn.js";
import { KNOWLEDGE_MAINTAIN_SPEC, KNOWLEDGE_TOPIC_SPEC } from "./write-tool-specs.js";

interface KnowledgeTopicParameters {
	action: "list" | "resume" | "update" | "archive";
	query?: string;
	include_archived?: boolean;
	topic?: string;
	id?: string;
	expected_revision?: number;
	title?: string;
	summary?: string;
	aliases?: string[];
	entities?: string[];
	unresolvedQuestions?: string[];
	keyFindings?: unknown;
	claims?: Record<string, unknown>[];
}

async function updateTopic(s: Session, p: KnowledgeTopicParameters, ctx: Context) {
	const c = await requireTopicTurn(s, ctx);
	if (!p.id) throw new Error("id is required");
	if (!Number.isSafeInteger(p.expected_revision)) throw new Error("expected_revision is required");
	const memory = topicMemoryFor(s, c);
	const { id, title, summary, aliases, entities, unresolvedQuestions, keyFindings, claims } = p;
	const updated = await memory.update(
		{ id, title, summary, aliases, entities, unresolvedQuestions, keyFindings, claims },
		p.expected_revision as number,
	);
	s.activeTopic = (await memory.get(id)).matches[0] || s.activeTopic;
	return result({ status: "updated", revision: updated.revision, topic: s.activeTopic });
}

async function archiveTopic(s: Session, p: KnowledgeTopicParameters, ctx: Context) {
	const c = await requireTopicTurn(s, ctx);
	if (!p.id) throw new Error("id is required");
	if (!Number.isSafeInteger(p.expected_revision)) throw new Error("expected_revision is required");
	const updated = await topicMemoryFor(s, c).archive(p.id, p.expected_revision as number);
	if (s.activeTopic?.id === p.id) s.activeTopic = null;
	return result({ status: "archived", revision: updated.revision, id: p.id });
}

function knowledgeTopicTool(s: Session) {
	return {
		...KNOWLEDGE_TOPIC_SPEC,
		execute: async (_id: string, p: KnowledgeTopicParameters, _s: unknown, _u: unknown, ctx: Context) => {
			if (p.action === "list") return listTopics(s, p, ctx);
			if (p.action === "resume") {
				if (!p.topic) throw new Error("topic is required");
				return resumeTopic(s, { topic: p.topic }, ctx);
			}
			if (p.action === "update") return updateTopic(s, p, ctx);
			if (p.action === "archive") return archiveTopic(s, p, ctx);
			throw new Error(`Unsupported knowledge_topic action: ${String(p.action)}`);
		},
	};
}

function maintainKnowledgeTool(s: Session) {
	return {
		...KNOWLEDGE_MAINTAIN_SPEC,
		execute: async (
			_id: string,
			p: { action: "reconcile" | "refresh-navigation" | "tidy_plan"; limit?: number; categories?: string[] },
			_s: unknown,
			_u: unknown,
			ctx: Context,
		) => {
			if (p?.action !== "reconcile" && p?.action !== "refresh-navigation" && p?.action !== "tidy_plan") {
				throw new Error(`Unsupported knowledge_maintain action: ${String(p?.action)}`);
			}
			const c = await ensureTurn(s, ctx);
			if (p.action === "tidy_plan") {
				await c.service.request("reconcile");
				const plan = await c.service.request("tidyPlan", {
					project: c.project,
					...(p.categories ? { categories: p.categories } : {}),
				});
				return result(await s.api.requireWriter().stageTidyPlan(c.binding.vaultId, plan as never));
			}
			return result(
				await s.api.withKnowledgeBinding(c.binding, async () =>
					p.action === "reconcile"
						? c.service.request("reconcile")
						: s.api.requireWriter().runNavigationMaintenance(c.service, c.project, p.limit || 3),
				),
			);
		},
	};
}

/** Unified topic-memory and maintenance tools; the full entry exposes them. */
export function topicWriteTools(s: Session) {
	return [knowledgeTopicTool(s), maintainKnowledgeTool(s)];
}
