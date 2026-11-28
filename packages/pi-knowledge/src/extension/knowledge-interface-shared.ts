// @ts-nocheck -- Pi event/tool payloads are untyped SDK data; split from internal-knowledge-extension (T633), which carried the same directive.
import type { KnowledgeExtensionHost } from "@gyoungwe/plugin-api/knowledge";
import { currentProject as compatibilityProject } from "../core/extension-helpers.js";
import { cardLink, flowCard } from "../core/flow-cards.js";

/**
 * 知识闭环（每轮引导）：先查本地 → 本地不够才联网 → 把联网所得按类型沉淀为新笔记（直接入库）→ 回答并标注来源。
 * 第二次问同类问题时，答案应来自上一次沉淀的本地笔记。
 */
export const LOCAL_FIRST_GUIDANCE =
	"Knowledge loop: (1) search the local Vault first with research_search_knowledge and read the best hits; " +
	"(2) only if local notes do not answer the question, look it up on the web (web_search / fetch); " +
	"(3) save what you learned from the web with research_deposit_knowledge as a new note of the right type " +
	"(paper = a publication with authors/year/DOI; software = a tool, its version, install and usage; method = a protocol or analysis method; idea = a hypothesis with its basis and how to test it; dataset = a reference genome, annotation or database with its exact version, source URL and checksum), " +
	"putting the URLs/DOIs in source_links — new notes go straight into the Vault without review; " +
	"(4) answer citing the Vault note paths you used and the web sources. Say plainly which parts came from local knowledge and which from the web.";

/** Wiki 候选卡：applied = 已保存（带历史），pending = 尚未进入正式知识。 */
export function wikiProposalCard(event) {
	const d = event.result?.details || {};
	return flowCard({
		key: d.id || event.toolCallId,
		kind: "wiki-proposal",
		title: "Wiki proposal",
		status: d.status === "applied" ? "applied" : "pending",
		path: d.path,
		detail:
			d.status === "applied"
				? "Saved with history; not scientific verification."
				: "Not yet part of live Wiki knowledge.",
		links: [d.path ? cardLink("note", d.path, "打开笔记", "flow.link.openNote") : null],
		source: event.toolName,
	});
}

/** Show Me 讲解卡：展示层产物，不是科学证据。 */
export function explainerCard(event) {
	const d = event.result?.details || {};
	return flowCard({
		key: d.note || event.toolCallId,
		kind: "explainer",
		title: "Show Me explainer",
		status: d.knowledge_status === "written" ? "explainer-archived" : d.knowledge_status || "failed",
		path: d.note,
		detail: "Presentation layer only; not scientific evidence.",
		links: [d.note ? cardLink("note", d.note, "打开笔记", "flow.link.openNote") : null],
		source: event.toolName,
	});
}

/** Resolves owner dependencies once; every session module reads ports from this bundle. */
export function resolveKnowledgeInterfaceApi(
	dependencies,
	initialHost: KnowledgeExtensionHost,
	legacyRuntimeHandshake,
) {
	const { publishExplainer, deliveryContract } = dependencies.host;
	const { readKnowledgeBinding, withKnowledgeBinding } = dependencies.config;
	const ui = dependencies.ui;
	const wiki = dependencies.wiki;
	const defaultHost: KnowledgeExtensionHost = {};
	const hostRef = { current: initialHost };
	const api = {
		legacyRuntimeHandshake,
		session: dependencies.session,
		publishExplainer,
		deliveryContract,
		readKnowledgeBinding,
		withKnowledgeBinding,
		knowledgeAvailable: dependencies.available ?? (() => Boolean(dependencies.config.knowledgeDirectory())),
		currentProject: dependencies.project ?? compatibilityProject,
		getKnowledgeService: dependencies.services.getKnowledgeService,
		registerAnswerPublication: dependencies.publication.registerAnswerPublication,
		saveSpecialistExplainer: dependencies.delivery.saveSpecialistExplainer,
		createKnowledgeSpecialists: dependencies.specialists.createKnowledgeSpecialists,
		createTopicMemory: dependencies.topics.createTopicMemory,
		beginKnowledgeFlow: ui.beginKnowledgeFlow,
		invalidateKnowledgeUi: ui.invalidateKnowledgeUi,
		noteKnowledgeOperation: ui.noteKnowledgeOperation,
		noteKnowledgeRead: ui.noteKnowledgeRead,
		noteKnowledgeSearch: ui.noteKnowledgeSearch,
		notifyKnowledgeUi: ui.notifyKnowledgeUi,
		requestWikiReviewUi: ui.requestWikiReviewUi,
		updateKnowledgeFlow: ui.updateKnowledgeFlow,
		autoApplyWikiProposal: wiki.autoApplyWikiProposal,
		decideWikiProposal: wiki.decideWikiProposal,
		listWikiProposals: wiki.listWikiProposals,
		mergeWikiProposal: wiki.mergeWikiProposal,
		previewWikiProposal: wiki.previewWikiProposal,
		stageWikiProposal: wiki.stageWikiProposal,
		configureKnowledgeExtensionHost(host: KnowledgeExtensionHost = {}): void {
			hostRef.current = { ...defaultHost, ...host };
		},
		// Legacy acceptance callbacks stay in the 1.x type until its next breaking release.
		// Registration is now a same-event-bus declaration owned by this extension.
		registerTool(pi, definition): void {
			(hostRef.current.registerTool || ((target, value) => target.registerTool(value)))(pi, definition);
		},
	};
	return Object.assign(api, {
		stageWikiUpdate: (service, ticket, cwd, input) => stageWikiUpdate(api, service, ticket, cwd, input),
		registerWikiReviewAcceptance: () => createWikiReviewAcceptance(api),
	});
}

/**
 * 暂存 Wiki 候选后立即尝试自动应用（自动审核模式）：新页面或 Agent 自己生成过的页面直接入库，
 * 已有人工内容或严格审核模式保持 pending，交给 Wiki 审核页。
 */
async function stageWikiUpdate(api, service, ticket, cwd, input) {
	const staged = await api.stageWikiProposal(service, ticket, cwd, input);
	const applied = await api.autoApplyWikiProposal(service, staged.id, staged.project, staged.proposalHash);
	if (applied.status !== "applied") return { ...staged, pendingReason: applied.reason };
	return { ...staged, ...applied, status: "applied", vaultWritten: true };
}

/** A review that cannot be read back stays unresolved; the verifier never invents a status. */
async function resolveWikiReview(api, review, { cwd }) {
	try {
		const service = await api.getKnowledgeService();
		const p = await api.previewWikiProposal(
			service,
			review.id,
			review.project || (await api.currentProject(cwd)),
		);
		const stale = p.sources.some((s) => s.changed);
		return {
			status: p.status,
			path: p.path,
			stale,
			...(p.status === "rejected" || stale ? { reason: "wiki-rejected-or-stale" } : {}),
		};
	} catch {
		return null;
	}
}

/**
 * wiki_review 里程碑验收（挂钩 2）：research_propose_wiki_update 产生的候选是「待外部审阅的对象」，
 * 只有用户在 Wiki 审阅页通过（宿主读回 applied 且来源未变）才算完成；任务卡上的「确认」不能替代。
 */
function createWikiReviewAcceptance(api) {
	return {
		evidenceKind: "wiki-applied",
		operationVerifier: "wiki-review-record-not-scientific-proof",
		label: () => "Wiki 更新经你在审阅页确认",
		acknowledgeError: {
			code: "wiki-review-required",
			message: "Use the existing Wiki review entry; task cards cannot approve live Wiki.",
		},
		observe: (event, details) =>
			event.toolName === "research_propose_wiki_update" && details?.id
				? { id: String(details.id), ...(details.project ? { project: String(details.project) } : {}) }
				: null,
		resolve: (review, context) => resolveWikiReview(api, review, context),
		pending: () => ({
			reason: "Wiki 上的修改还没经过你审阅通过",
			next: "去 Wiki 审阅页看一下这次改了什么，通过或打回都在那里操作",
		}),
	};
}
