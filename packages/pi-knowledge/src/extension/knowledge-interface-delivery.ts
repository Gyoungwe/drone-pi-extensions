import { join, resolve } from "node:path";
import { summaryDeliveryClaims } from "../core/delivery-claims.js";
import { explainerTopicId } from "../core/extension-helpers.js";
import { guardResearchToolResult, type ResearchToolResultEvent } from "../core/tool-result-guard.js";
import { autoTopicCandidate } from "../core/topic-candidate.js";
import { legacyTopicRunHash, topicRunHash } from "../core/topic-memory.js";
import { deliverVerifiedSourceReceipt } from "./knowledge-interface-receipt-delivery.js";
import type { KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type {
	KnowledgeHookContext as Context,
	KnowledgeToolArgs,
	KnowledgeToolDetails,
	KnowledgeToolEvent,
} from "./knowledge-interface-shared.js";
import {
	appendBootstrap,
	appendFooter,
	knowledgeTool,
	promoteKnowledgeTurn,
} from "./knowledge-interface-turn.js";
import {
	autoWikiCandidate,
	type DeliverySession,
	observeOperation,
	type ReadEvidence,
	runSlug,
} from "./knowledge-interface-wiki-delivery.js";

/** A saved research_summarize_run result; delivery reads these fields unguarded, as before. */
interface SavedSummaryEvent extends KnowledgeToolEvent {
	result: {
		details: KnowledgeToolDetails & {
			run: string;
			delivery_receipt: { sources: { path: string; sha256: string }[] };
		};
	};
}

interface SummaryDelivery {
	event: SavedSummaryEvent;
	ctx: Context;
	args: KnowledgeToolArgs;
	evidence: ReadEvidence;
	deliveredClaims: ReturnType<typeof summaryDeliveryClaims>;
	deliveredSources: { path: string; hash: string }[];
}
type SpecialistAnswer = Awaited<ReturnType<Session["specialists"]["run"]>>;

const EVIDENCE_SCOPE_FOOTER =
	"【本轮证据范围（程序记录）】此处复用证据来自整理笔记；PDF 页码、HTML 章节是笔记登记的历史原文定位，不代表本轮重新阅读全文。双库身份和引文一致性检查不等于科学结论验证。精确哈希与库状态以原生核对记录为准。";

/** Tool observers: result guard, execution start bookkeeping and summary delivery. */
export function registerTurnObservers(s: Session) {
	const { pi } = s;
	pi.on("tool_result", (event: ResearchToolResultEvent) => guardResearchToolResult(event));
	pi.on("tool_execution_start", (event: KnowledgeToolEvent, ctx: Context) => {
		if (knowledgeTool(event.toolName)) promoteKnowledgeTurn(s, ctx);
		if (
			event.toolName === "research_summarize_run" ||
			event.toolName === "research_deposit_research_note" ||
			event.toolName === "evidence_capture" ||
			event.toolName === "knowledge_wiki" ||
			event.toolName === "research_propose_wiki_update"
		)
			s.toolInputs.set(event.toolCallId, event.args || {});
		if (
			event.toolName === "research_propose_wiki_update" ||
			(event.toolName === "knowledge_wiki" && event.args?.action === "propose")
		)
			s.explicitTopicProposal = true; // avoid a duplicate auto candidate in the same parallel batch
	});
	pi.on("tool_execution_end", (event: KnowledgeToolEvent, ctx: Context) => onToolExecutionEnd(s, event, ctx));
}

function summaryDeliverable(s: Session, event: KnowledgeToolEvent, ctx: Context): event is SavedSummaryEvent {
	return !(
		s.readOnly ||
		event.toolName !== "research_summarize_run" ||
		event.isError ||
		!event.result?.details?.summary_saved ||
		!s.current ||
		s.current.cwd !== resolve(ctx.cwd) ||
		s.current.binding.depositMode === "run-only"
	);
}

async function onToolExecutionEnd(s: Session, event: KnowledgeToolEvent, ctx: Context) {
	// Some hosts only emit execution-end for a tool call.  Promote on a
	// successful knowledge operation as well as execution-start so a real read
	// can never finish under the ordinary-chat publication mode.
	if (knowledgeTool(event.toolName) && !event.isError) promoteKnowledgeTurn(s, ctx);
	const gate = event.result?.details?.evidence_gate;
	if (
		event.toolName === "research_loop" &&
		!event.isError &&
		gate?.answerable &&
		gate.reuse_count > 0 &&
		!s.deliveryFooter?.includes("本轮证据范围（程序记录）")
	)
		appendFooter(s, EVIDENCE_SCOPE_FOOTER);
	s.api.noteKnowledgeOperation(ctx, event);
	const args = s.toolInputs.get(event.toolCallId) || {};
	s.toolInputs.delete(event.toolCallId);
	if (event.toolName === "knowledge_explainer" || event.toolName === "research_archive_explainer") {
		if (!event.isError && event.result?.details?.knowledge_status === "written") {
			s.explainerArchived = true;
			appendFooter(s, `Show Me：已归档到知识库 ${event.result.details.note}；属于展示层，不作为科学证据。`);
		}
		return;
	}
	if (
		(event.toolName === "research_propose_wiki_update" ||
			(event.toolName === "knowledge_wiki" && args.action === "propose")) &&
		!event.isError
	) {
		s.explicitTopicProposal = true;
		return;
	}
	if (
		(event.toolName === "research_deposit_research_note" || event.toolName === "evidence_capture") &&
		!s.readOnly &&
		!event.isError &&
		s.current &&
		s.current.cwd === resolve(ctx.cwd) &&
		s.current.binding.depositMode !== "run-only"
	) {
		try {
			await deliverVerifiedSourceReceipt(s as DeliverySession, event, ctx, args);
		} catch (error) {
			const message = `来源回执校验未通过，未自动生成主题 Wiki 候选：${String((error as Error).message).slice(0, 500)}。`;
			appendFooter(s, "主题知识：来源回执未通过校验，已仅保留原始研究笔记。");
			s.api.notifyKnowledgeUi(message, "warning", ctx.sessionId || null);
			appendBootstrap(s, `Host delivery status: ${message}`);
		}
		return;
	}
	if (!summaryDeliverable(s, event, ctx)) return;
	try {
		// summaryDeliverable checked `current`; see DeliverySession for why reads stay live.
		await deliverSummary(s as DeliverySession, event, ctx, args);
	} catch (error) {
		const message = `研究摘要已保存；主题候选未自动生成：${String((error as Error).message).slice(0, 500)}。可先读取现有主题或证据后再手动提议。`;
		appendFooter(s, "主题知识：研究摘要已保存，但自动 Wiki 候选生成失败；可读取现有主题/证据后再提议。");
		s.api.notifyKnowledgeUi(message, "warning", ctx.sessionId || null);
		appendBootstrap(s, `Host delivery status: ${message}`);
	}
}

/** Evidence bound to both the current read receipts and the summary's delivery receipt. */
async function boundedEvidence(s: DeliverySession, event: SavedSummaryEvent, ctx: Context) {
	const readEvidence = await s.current.service.currentReadEvidence(s.current.ticket, ctx.cwd, { limit: 12 });
	const deliveredSources = event.result.details.delivery_receipt.sources.map((source) => ({
		path: source.path,
		hash: source.sha256,
	}));
	const evidence = {
		...readEvidence,
		sources: readEvidence.sources.filter((source) =>
			deliveredSources.some((bound) => bound.path === source.path && bound.hash === source.hash),
		),
	};
	return { evidence, deliveredSources };
}

async function deliverSummary(
	s: DeliverySession,
	event: SavedSummaryEvent,
	ctx: Context,
	args: KnowledgeToolArgs,
) {
	const deliveredClaims = summaryDeliveryClaims(event.result.details, String(args.summary_markdown || ""));
	const { evidence, deliveredSources } = await boundedEvidence(s, event, ctx);
	if (!evidence.sources.length) return;
	if (
		deliveredClaims.some(
			(claim) =>
				!evidence.sources.some(
					(source) => source.path === claim.sourcePath && source.hash === claim.sourceHash,
				),
		)
	)
		throw new Error(
			"A delivered memory claim is outside the bounded current knowledge-read evidence; topic memory was not updated",
		);
	const delivery: SummaryDelivery = { event, ctx, args, evidence, deliveredClaims, deliveredSources };
	await recordTopicMemory(s, delivery);
	await autoExplainer(s, delivery);
	await autoWikiCandidate(s, delivery);
}

/** The topic-memory record input for one delivered summary (exported for its run-hash test). */
export function memoryInput(
	s: DeliverySession,
	{ event, ctx, args, evidence, deliveredClaims, deliveredSources }: SummaryDelivery,
) {
	const summary = String(args.summary_markdown || "");
	const candidate = autoTopicCandidate({
		summary: args.summary_markdown,
		query: s.current.query,
		resultSlug: args.result_slug,
		sourcePaths: evidence.sources.map((source) => source.path),
	});
	return {
		topicId: explainerTopicId(s.activeTopic?.id || args.result_slug || runSlug(args)),
		// An ineligible candidate has no title; fall back to the query as before.
		title: (candidate.eligible && candidate.input.title) || s.current.query,
		summary,
		entities: summary.match(/\b[A-Z][A-Za-z0-9_-]{2,}\b/g)?.slice(0, 24) || [],
		unresolvedQuestions: summary
			.split(/\n/)
			.filter((line) => /\?|unknown|unresolved|future work/i.test(line))
			.slice(0, 16),
		sources: evidence.sources.map((source) => ({ path: source.path, hash: source.hash })),
		claims: deliveredClaims,
		artifacts: [event.result.details.run, args.run_dir].filter(Boolean),
		sessionId: ctx.sessionId || null,
		runHash: topicRunHash(args.summary_markdown, deliveredSources, s.current.project),
		// Lets a replay of a run recorded before T648 still match its stored hash.
		legacyRunHash: legacyTopicRunHash(args.summary_markdown, deliveredSources),
		lastRunId: event.result.details.run || args.run_dir || null,
	};
}

async function recordTopicMemory(s: DeliverySession, delivery: SummaryDelivery) {
	const { ctx } = delivery;
	const input = memoryInput(s, delivery);
	if (!s.topicMemory)
		s.topicMemory = s.api.createTopicMemory({ binding: s.current.binding, project: s.current.project });
	try {
		const receipt = await s.topicMemory.record(input);
		if (!receipt.topic) return;
		s.activeTopic = receipt.topic;
		s.api.noteKnowledgeOperation(ctx, {
			toolName: "research_topic_memory",
			toolCallId: `topic-memory:${receipt.topic.id}`,
			result: { details: receipt },
			isError: false,
		});
		appendFooter(
			s,
			`主题记忆：${receipt.classification}（${receipt.topic.title}）；仅作导航，仍需本轮重读来源。`,
		);
		appendBootstrap(
			s,
			`Topic memory receipt: ${JSON.stringify({ classification: receipt.classification, topicId: receipt.topic.id, revision: receipt.revision })}`,
		);
	} catch (error) {
		appendFooter(
			s,
			`主题记忆未更新：${String((error as Error).message).slice(0, 300)}；正式知识与证据门禁不受影响。`,
		);
	}
}

async function autoExplainer(s: DeliverySession, { event, ctx, args, evidence }: SummaryDelivery) {
	const paths = evidence.sources.map((source) => source.path);
	if (
		!paths.length ||
		s.explainerArchived ||
		!s.api.deliveryContract(s.specialists.goal(), { showMeAvailable: true })
	)
		return;
	const answer = await s.specialists.run(ctx, "explainer", {
		automatic: true,
		sourcePaths: paths.slice(0, 4),
		sourceHashes: evidence.sources
			.slice(0, 4)
			.map((source) => source.hash)
			.filter(Boolean),
		summary: String(args.summary_markdown || "").slice(0, 10000),
	});
	if (answer.status === "completed") await archiveAutoExplainer(s, event, ctx, args, answer);
	else if (answer.status !== "skipped") appendFooter(s, "Show Me：讲解员未完成，没有声称生成或归档成功。");
}

async function archiveAutoExplainer(
	s: DeliverySession,
	event: SavedSummaryEvent,
	ctx: Context,
	args: KnowledgeToolArgs,
	answer: Extract<SpecialistAnswer, { status: "completed" }>,
) {
	try {
		const runDir = join(event.result.details.run, "..");
		const archived = await s.api.saveSpecialistExplainer(s.current, ctx, {
			runDir,
			topicId: explainerTopicId(null, args.result_slug || runSlug(args)),
			answer,
		});
		s.explainerArchived = archived.knowledge_status === "written";
		await observeOperation(s, ctx, "knowledge_explainer", `specialist:${answer.id}`, archived);
		appendFooter(s, `Show Me：讲解员已生成并归档到 ${archived.note}；展示层，不是科学证据。`);
	} catch (error) {
		appendFooter(s, "Show Me：讲解员已返回，但产物归档未完成；请查看错误后继续。");
		s.api.notifyKnowledgeUi(String((error as Error).message).slice(0, 400), "warning", ctx.sessionId || null);
	}
}
