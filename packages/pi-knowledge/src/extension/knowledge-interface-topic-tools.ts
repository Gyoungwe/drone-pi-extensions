import { result } from "../core/extension-helpers.js";
import type { KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context } from "./knowledge-interface-shared.js";
import { ensureTurn, requireTopicTurn, topicMemoryFor } from "./knowledge-interface-turn.js";
import { ARCHIVE_TOPIC_SPEC, MAINTAIN_KNOWLEDGE_SPEC, UPDATE_TOPIC_SPEC } from "./write-tool-specs.js";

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
		...UPDATE_TOPIC_SPEC,
		execute: async (_id: string, p: UpdateTopicParameters, _s: unknown, _u: unknown, ctx: Context) =>
			updateTopic(s, p, ctx),
	};
}

function archiveTopicTool(s: Session) {
	return {
		...ARCHIVE_TOPIC_SPEC,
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
		...MAINTAIN_KNOWLEDGE_SPEC,
		execute: async (
			_id: string,
			p: { action: "reconcile" | "refresh-navigation"; limit?: number },
			_s: unknown,
			_u: unknown,
			ctx: Context,
		) => {
			const c = await ensureTurn(s, ctx);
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

/** Topic-memory writes and explicit maintenance; the full entry exposes them. */
export function topicWriteTools(s: Session) {
	return [updateTopicTool(s), archiveTopicTool(s), maintainKnowledgeTool(s)];
}
