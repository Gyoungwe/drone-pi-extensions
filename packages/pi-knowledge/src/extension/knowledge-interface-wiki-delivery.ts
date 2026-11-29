import type { KnowledgeService } from "../core/service.js";
import type { TaskFeedbackEvent } from "../core/task-feedback.js";
import { autoTopicCandidate, type TopicCandidate } from "../core/topic-candidate.js";
import type { KnowledgeTurn, KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context, KnowledgeToolArgs } from "./knowledge-interface-shared.js";
import { appendBootstrap, appendFooter } from "./knowledge-interface-turn.js";

/**
 * A session whose summary delivery checked `current`. Reads of `s.current` stay live, so a
 * turn reset during delivery still fails inside the caller's catch exactly as before.
 */
export type DeliverySession = Session & { current: KnowledgeTurn };

/** Current read evidence, narrowed by delivery to the summary's own delivery receipt. */
export type ReadEvidence = Awaited<ReturnType<KnowledgeService["currentReadEvidence"]>>;
// core/wiki-review.ts (still type-unchecked) types the merge result `unknown`; fields from its return literal.
type MergedProposal = Record<string, unknown> & { id: string; sources: unknown[] };

const CONFLICT_MESSAGE =
	"主题存在同条件相反的结构化观察；旧来源与新来源均已保留，未自动生成或覆盖 Wiki。请先比较条件并选择合并、并列保留或标记旧结论过时。";

/** The run directory's parent name doubles as the result slug when the tool omitted one. */
export function runSlug(args: KnowledgeToolArgs) {
	return String(args.run_dir || "")
		.split(/[\\/]/)
		.slice(-2, -1)[0];
}

/** Records a host-performed operation in both the UI flow and the task feedback ledger. */
export async function observeOperation(
	s: Session,
	ctx: Context,
	toolName: string,
	toolCallId: string,
	details: TaskFeedbackEvent["details"],
) {
	s.api.noteKnowledgeOperation(ctx, { toolName, toolCallId, result: { details }, isError: false });
	await s.feedback.observe({ toolName, toolCallId, details, content: [], isError: false }, ctx);
}

function hostStatus(s: Session, ctx: Context, footer: string, message: string, level: "info" | "warning") {
	appendFooter(s, footer);
	s.api.notifyKnowledgeUi(message, level, ctx.sessionId || null);
}

/** After a delivered summary: stage (or merge into) one topic Wiki candidate unless already proposed. */
export async function autoWikiCandidate(
	s: DeliverySession,
	{ ctx, args, evidence }: { ctx: Context; args: KnowledgeToolArgs; evidence: ReadEvidence },
) {
	if (s.explicitTopicProposal) return;
	if (s.activeTopic?.status === "conflict-candidate") {
		hostStatus(s, ctx, `主题知识：${CONFLICT_MESSAGE}`, CONFLICT_MESSAGE, "warning");
		appendBootstrap(s, `Host delivery status: ${CONFLICT_MESSAGE}`);
		return;
	}
	const candidate = autoTopicCandidate({
		summary: args.summary_markdown,
		query: s.current.query,
		resultSlug: args.result_slug || runSlug(args),
		sourcePaths: evidence.sources.map((source) => source.path),
	});
	if (!candidate.eligible) {
		const message = `研究摘要已保存，但未自动生成主题 Wiki 候选：${candidate.reason}。正式知识未受影响。`;
		hostStatus(
			s,
			ctx,
			`主题知识：未自动生成 Wiki 候选（${candidate.reason}）；正式知识未受影响。`,
			message,
			"warning",
		);
		appendBootstrap(s, `Host delivery status: ${message}`);
		return;
	}
	await editCandidate(s, ctx, candidate, evidence);
	const existing = (await s.api.listWikiProposals(s.current.service, s.current.project)).items.find(
		(item) => item.path === candidate.input.path,
	);
	if (existing) await mergeIntoExisting(s, ctx, candidate, existing);
	else await stageCandidate(s, ctx, candidate);
}

async function editCandidate(s: Session, ctx: Context, candidate: TopicCandidate, evidence: ReadEvidence) {
	const edited = await s.specialists.run(ctx, "wiki", {
		automatic: true,
		sourcePaths: candidate.input.source_paths.slice(0, 4),
		sourceHashes: evidence.sources
			.slice(0, 4)
			.map((source) => source.hash)
			.filter(Boolean),
		summary: candidate.input.markdown.slice(0, 10000),
		targetPath: candidate.input.path,
	});
	if (edited.status === "completed") {
		// The wiki role's submit schema requires markdown (specialistSubmitSchema).
		candidate.input.markdown = edited.data.markdown as string;
		candidate.input.source_paths = edited.data.source_paths;
		candidate.input.rationale =
			"Drafted by the isolated knowledge-wiki-editor from bounded current source readings. Requires human review; not scientific verification.";
	} else if (edited.status !== "skipped")
		appendFooter(s, "Wiki 修订员未完成；保留原研究摘要候选作为待审草稿，未自动批准。");
}

async function mergeIntoExisting(
	s: DeliverySession,
	ctx: Context,
	candidate: TopicCandidate,
	existing: { id: string; title: string; path: string },
) {
	const merged = (await s.api.mergeWikiProposal(s.current.service, s.current.ticket, ctx.cwd, existing.id, {
		markdown: candidate.input.markdown,
		rationale:
			"Accumulated from another completed evidence-gated research round on the same exact topic path.",
		source_paths: candidate.input.source_paths,
	})) as MergedProposal;
	s.explicitTopicProposal = true;
	await observeOperation(s, ctx, "research_propose_wiki_update", `auto-topic-merge:${merged.id}`, merged);
	hostStatus(
		s,
		ctx,
		`主题知识：本轮已并入待审核候选「${existing.title}」（${merged.sources.length} 个累计来源）；尚未进入正式知识。`,
		`本轮新证据已合并进同一主题 Wiki 待审核候选「${existing.title}」，没有创建第二个候选。请在 Wiki 审核中查看累计修改。`,
		"info",
	);
	appendBootstrap(
		s,
		`Host delivery status: merged research round into pending topic proposal ${existing.id} at ${existing.path}.`,
	);
}

async function stageCandidate(s: DeliverySession, ctx: Context, candidate: TopicCandidate) {
	const staged = await s.api.stageWikiUpdate(s.current.service, s.current.ticket, ctx.cwd, candidate.input);
	if (staged.status === "pending") s.api.requestWikiReviewUi(ctx, staged.id);
	if (s.topicMemory && s.activeTopic?.id)
		await s.topicMemory.link(s.activeTopic.id, { proposalIds: [staged.id], artifacts: [staged.path] });
	s.explicitTopicProposal = true;
	await observeOperation(s, ctx, "research_propose_wiki_update", `auto-topic:${staged.id}`, staged);
	const applied = staged.status === "applied";
	const title = candidate.input.title;
	hostStatus(
		s,
		ctx,
		applied
			? `主题知识：已写入 ${staged.path}。`
			: `主题知识：已自动生成待审核 Wiki 候选「${title}」（${staged.path}）；该页已有人工内容，需你审核后才进入正式知识。`,
		applied
			? `已根据本轮证据把主题 Wiki「${title}」写入知识库（${staged.path}）。`
			: `已根据本轮证据与研究摘要自动生成主题 Wiki 候选「${title}」，尚未进入正式知识。请在 Wiki 审核中确认、拒绝或保留待审。`,
		"info",
	);
	s.api.invalidateKnowledgeUi();
	appendBootstrap(
		s,
		`Host delivery status: auto topic proposal ${staged.id} at ${staged.path}; pending human review, not verified knowledge.`,
	);
}
