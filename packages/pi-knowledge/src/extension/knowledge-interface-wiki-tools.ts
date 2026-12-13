import { explainerTopicId, result } from "../core/extension-helpers.js";
import { searchExplainers } from "./knowledge-interface-read-tools.js";
import type { KnowledgeTurn, KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context, WikiProposalInput } from "./knowledge-interface-shared.js";
import { appendFooter, ensureTurn } from "./knowledge-interface-turn.js";
import {
	KNOWLEDGE_DELEGATE_SPEC,
	KNOWLEDGE_EXPLAINER_SPEC,
	KNOWLEDGE_WIKI_SPEC,
} from "./write-tool-specs.js";

interface DelegateParameters {
	role: string;
	task: string;
	source_paths?: string[];
	run_dir?: string;
	topic_id?: string;
	target_path?: string;
}

interface KnowledgeExplainerParameters {
	action: "search" | "archive";
	query?: string;
	limit?: number;
	result_file?: string;
	topic_id?: string;
	title?: string;
	summary?: string;
	source_paths?: string[];
}

interface KnowledgeWikiParameters extends Partial<WikiProposalInput> {
	action: "propose" | "review_status";
	id?: string;
}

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
		toolName: "knowledge_wiki",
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
	s.api.noteKnowledgeOperation(ctx, {
		toolName: "knowledge_explainer",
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
	const c = await ensureTurn(s, ctx);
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
		...KNOWLEDGE_DELEGATE_SPEC,
		execute: async (id: string, p: DelegateParameters, _signal: unknown, _update: unknown, ctx: Context) =>
			delegateKnowledge(s, id, p, ctx),
	};
}

function knowledgeExplainerTool(s: Session) {
	return {
		...KNOWLEDGE_EXPLAINER_SPEC,
		execute: async (
			_id: string,
			p: KnowledgeExplainerParameters,
			_signal: unknown,
			_update: unknown,
			ctx: Context,
		) => {
			if (p.action === "search") {
				if (!p.query) throw new Error("query is required");
				return searchExplainers(s, { query: p.query, limit: p.limit }, ctx);
			}
			if (p.action === "archive") {
				if (!p.result_file || !p.title || !p.source_paths?.length)
					throw new Error("result_file, title, and source_paths are required");
				const c = await ensureTurn(s, ctx);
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
			}
			throw new Error(`Unsupported knowledge_explainer action: ${String(p.action)}`);
		},
	};
}

function knowledgeWikiTool(s: Session) {
	return {
		...KNOWLEDGE_WIKI_SPEC,
		execute: async (
			_id: string,
			p: KnowledgeWikiParameters,
			_signal: unknown,
			_update: unknown,
			ctx: Context,
		) => {
			if (p?.action !== "review_status" && p?.action !== "propose") {
				throw new Error(`Unsupported knowledge_wiki action: ${String(p?.action)}`);
			}
			const c = await ensureTurn(s, ctx);
			if (p.action === "review_status") {
				return result(
					p.id
						? await s.api.previewWikiProposal(c.service, p.id, c.project)
						: await s.api.listWikiProposals(c.service, c.project),
				);
			}
			const staged = await s.api.stageWikiUpdate(c.service, c.ticket, ctx.cwd, p as WikiProposalInput);
			if (staged.status === "pending") s.api.requestWikiReviewUi(ctx, staged.id);
			return result(staged);
		},
	};
}

/** Delegation, explainer and Wiki tools; the full entry exposes them. */
export function wikiWriteTools(s: Session) {
	return [delegateTool(s), knowledgeExplainerTool(s), knowledgeWikiTool(s)];
}
