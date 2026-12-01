import { explainerTopicId, result } from "../core/extension-helpers.js";
import type { KnowledgeTurn, KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import {
	type KnowledgeHookContext as Context,
	explainerCard,
	type WikiProposalInput,
	wikiProposalCard,
} from "./knowledge-interface-shared.js";
import { appendFooter, requireTurn } from "./knowledge-interface-turn.js";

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

/** A fresh schema per tool, as each registration owned its own literal before T633. */
const sourcePaths = () => ({
	type: "array",
	description:
		"Vault-relative Markdown SOURCE notes read this turn, e.g. Library/Papers/source.md. Never results/*.pdf or URLs.",
	items: { type: "string" },
	minItems: 1,
	maxItems: 12,
});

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
		name: "research_delegate_knowledge",
		drone: { capabilities: ["research", "knowledge"], subagent: "exclude" },
		label: "Obsidian · 专用子智能体",
		description:
			"Delegate bounded knowledge work to an isolated navigator, evidence curator, Wiki editor, or Show Me explainer. No parent history or ambient skills are copied. Returns compact results only; publication/approval remains host-controlled.",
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
		execute: async (id: string, p: DelegateParameters, _signal: unknown, _update: unknown, ctx: Context) =>
			delegateKnowledge(s, id, p, ctx),
	};
}

function archiveExplainerTool(s: Session) {
	return {
		name: "research_archive_explainer",
		drone: {
			capabilities: ["research", "knowledge", "visualization"],
			subagent: "exclude",
			activity: { text: "正在归档 Show Me 讲解…", phase: "archive" },
			flow: "explainer",
			flowCards: explainerCard,
		},
		label: "Obsidian · 归档 Show Me 讲解",
		description:
			"Archive a generated HTML/Markdown explainer from the configured results directory into Library/Explainers plus a versioned attachment. Presentation layer only; source paths must be actual current-turn evidence reads and the explainer cannot support Wiki evidence.",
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
		name: "research_propose_wiki_update",
		drone: {
			capabilities: ["research", "knowledge"],
			subagent: "exclude",
			activity: { text: "正在准备待审核的 Wiki 修改…", phase: "deposit" },
			flow: "wiki-proposal",
			flowCards: wikiProposalCard,
		},
		label: "Obsidian · 更新 Wiki",
		description:
			"Write a Wiki update from actual read source_paths (Vault-relative .md notes). In automatic review mode a new page, or a page previously written by the agent, is written immediately (status=applied); a page with human edits, or strict review mode, stays pending until the user accepts it in Wiki review (pending text is not live knowledge). Do not retry a write just because a reminder remains.",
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
		drone: { readOnly: true, capabilities: ["research", "knowledge"] },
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

/** Delegation, explainer archive and Wiki proposal tools plus the review status; registered for writable sessions. */
export function registerWikiTools(s: Session) {
	s.api.registerTool(s.pi, delegateTool(s));
	s.api.registerTool(s.pi, archiveExplainerTool(s));
	s.api.registerTool(s.pi, proposeWikiTool(s));
	registerWikiReviewStatusTool(s);
}

/** Lists or previews staged Wiki updates from storage and the Vault; it never writes, so read-only sessions get it too. */
export function registerWikiReviewStatusTool(s: Session) {
	s.api.registerTool(s.pi, wikiReviewStatusTool(s));
}
