import { explainerTopicId, result } from "../core/extension-helpers.js";
import type { KnowledgeTurn, KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import {
	type KnowledgeHookContext as Context,
	explainerCard,
	type WikiProposalInput,
	wikiProposalCard,
} from "./knowledge-interface-shared.js";
import { appendFooter, requireTurn } from "./knowledge-interface-turn.js";
import { ARCHIVE_EXPLAINER_SPEC, DELEGATE_SPEC, PROPOSE_WIKI_SPEC } from "./write-tool-specs.js";

/** Tool parameters as Pi validated them against the schemas below. */
interface DelegateParameters {
	role: string;
	task: string;
	source_paths?: string[];
	run_dir?: string;
	topic_id?: string;
	target_path?: string;
}
interface ArchiveExplainerParameters {
	result_file: string;
	topic_id?: string;
	title: string;
	summary?: string;
	source_paths: string[];
}
/** Callers hand over only completed answers (delegateKnowledge returns early otherwise). */
type SpecialistAnswer = Extract<Awaited<ReturnType<Session["specialists"]["run"]>>, { status: "completed" }>;

async function delegatedWiki(
	s: Session,
	id: string,
	p: DelegateParameters,
	ctx: Context,
	c: KnowledgeTurn,
	answer: SpecialistAnswer,
) {
	const staged = await s.api.stageWikiUpdate(c.service, c.ticket, ctx.cwd, {
		path: p.target_path,
		title: answer.data.title,
		markdown: answer.data.markdown,
		rationale: answer.data.summary,
		source_paths: answer.data.source_paths,
	});
	s.explicitTopicProposal = true;
	if (staged.status === "pending") s.api.requestWikiReviewUi(ctx, staged.id);
	s.api.noteKnowledgeOperation(ctx, {
		toolName: "research_propose_wiki_update",
		toolCallId: id,
		result: { details: staged },
		isError: false,
	});
	appendFooter(
		s,
		staged.status === "applied"
			? `Wiki 修订员：已写入 ${staged.path}。`
			: `Wiki 修订员：已生成待审核候选 ${staged.path}，尚未进入正式知识。`,
	);
	return result({
		...s.specialists.compact(answer),
		proposal: { id: staged.id, path: staged.path, status: staged.status },
	});
}

async function delegatedExplainer(
	s: Session,
	id: string,
	p: DelegateParameters,
	ctx: Context,
	c: KnowledgeTurn,
	answer: SpecialistAnswer,
) {
	const archived = await s.api.saveSpecialistExplainer(c, ctx, {
		runDir: p.run_dir,
		topicId: p.topic_id,
		answer,
	});
	s.explainerArchived = archived.knowledge_status === "written";
	if (s.explainerArchived) await s.publication.recordDelivery(ctx, archived.note);
	s.api.noteKnowledgeOperation(ctx, {
		toolName: "research_archive_explainer",
		toolCallId: id,
		result: { details: archived },
		isError: false,
	});
	appendFooter(s, `Show Me：讲解员已归档 ${archived.note}；展示层，不是科学证据。`);
	return result({
		...s.specialists.compact(answer),
		artifact: { note: archived.note, path: archived.result_file },
	});
}

async function delegateKnowledge(s: Session, id: string, p: DelegateParameters, ctx: Context) {
	const c = requireTurn(s, ctx);
	if (p.role === "wiki" && !p.target_path) throw new Error("Wiki delegation requires target_path");
	if (p.role === "explainer" && (!p.run_dir || !p.topic_id))
		throw new Error("Explainer delegation requires run_dir and topic_id");
	const sources = p.source_paths || [];
	if (["wiki", "explainer"].includes(p.role)) {
		if (c.binding.depositMode === "run-only") throw new Error("run-only disallows candidate/artifact writes");
		await c.service.evidenceReceipts(c.ticket, ctx.cwd, sources);
	}
	const answer = await s.specialists.run(ctx, p.role, {
		task: p.task,
		sourcePaths: sources,
		targetPath: p.role === "wiki" ? p.target_path : null,
	});
	if (answer.status !== "completed") return result(s.specialists.compact(answer));
	if (p.role === "wiki") return delegatedWiki(s, id, p, ctx, c, answer);
	if (p.role === "explainer") return delegatedExplainer(s, id, p, ctx, c, answer);
	return result(s.specialists.compact(answer));
}

function delegateTool(s: Session) {
	return {
		...DELEGATE_SPEC,
		execute: async (id: string, p: DelegateParameters, _signal: unknown, _update: unknown, ctx: Context) =>
			delegateKnowledge(s, id, p, ctx),
	};
}

function archiveExplainerTool(s: Session) {
	return {
		...ARCHIVE_EXPLAINER_SPEC,
		execute: async (
			_id: string,
			p: ArchiveExplainerParameters,
			_signal: unknown,
			_update: unknown,
			ctx: Context,
		) => {
			const c = requireTurn(s, ctx);
			const receipts = await c.service.evidenceReceipts(c.ticket, ctx.cwd, p.source_paths);
			const data = await s.api.publishExplainer({
				cwd: ctx.cwd,
				project: c.project,
				topicId: explainerTopicId(p.topic_id, p.title),
				title: p.title,
				artifactPath: p.result_file,
				summary: p.summary || "",
				sources: receipts.sources,
			});
			return result(data);
		},
	};
}

function proposeWikiTool(s: Session) {
	return {
		...PROPOSE_WIKI_SPEC,
		execute: async (_id: string, p: WikiProposalInput, _signal: unknown, _update: unknown, ctx: Context) => {
			const c = requireTurn(s, ctx);
			const staged = await s.api.stageWikiUpdate(c.service, c.ticket, ctx.cwd, p);
			if (staged.status === "pending") s.api.requestWikiReviewUi(ctx, staged.id);
			return result(staged);
		},
	};
}

function wikiReviewStatusTool(s: Session) {
	return {
		name: "research_wiki_review_status",
		label: "Obsidian · 查看 Wiki 候选",
		description:
			"List or preview staged Wiki updates; this tool cannot approve or publish them. A pending candidate is not searchable knowledge or verified evidence.",
		parameters: { type: "object", properties: { id: { type: "string" } } },
		execute: async (_id: string, p: { id?: string }, _s: unknown, _u: unknown, ctx: Context) => {
			const c = requireTurn(s, ctx);
			return result(
				p.id
					? await s.api.previewWikiProposal(c.service, p.id, c.project)
					: await s.api.listWikiProposals(c.service, c.project),
			);
		},
	};
}

/** Delegation, explainer archive and Wiki proposal tools; the full entry exposes them. */
export function wikiWriteTools(s: Session) {
	return [delegateTool(s), archiveExplainerTool(s), proposeWikiTool(s)];
}

/** Lists or previews staged Wiki updates from storage and the Vault; it never writes. */
export function registerWikiReviewStatusTool(s: Session) {
	s.api.registerTool(s.pi, wikiReviewStatusTool(s));
}
