import type { KnowledgeExtensionHost } from "@gyoungwe/plugin-api/knowledge";
import type { KnowledgeConfigApi } from "../core/config.js";
import {
	currentProject as compatibilityProject,
	type SessionIdentityContext,
} from "../core/extension-helpers.js";
import { cardLink, type FlowEventContent, flowCard } from "../core/flow-cards.js";
import type { KnowledgeService } from "../core/service.js";
import type {
	KnowledgeInterfaceDependencies,
	KnowledgeSessionContext,
} from "./internal-knowledge-extension.js";

/**
 * Local minimal contracts for the Pi SDK 1.1 ExtensionAPI, hook context and tool events.
 * Hosts hand them over untyped; each member mirrors how these modules already read the
 * SDK value (required where read unguarded), so the types add no runtime check.
 */
export interface KnowledgePi {
	// `never` parameters accept every handler; each hook annotates the payload it reads.
	on(event: string, handler: (event: never, ctx: never) => unknown): void;
	events: {
		on(channel: string, handler: (payload: never) => unknown): () => void;
		emit(channel: string, payload: unknown): void;
	};
	appendEntry(customType: string, data: unknown): void;
	registerTool(definition: unknown): void;
	registerCommand(
		name: string,
		command: { description: string; handler(args: string, ctx: never): unknown },
	): void;
	sendMessage(message: { customType: string; display: boolean; content: string }): void;
	getCommands?(): { name: string; source: string }[];
}

export interface KnowledgeHookContext extends KnowledgeSessionContext, SessionIdentityContext {
	cwd: string;
	hasUI?: boolean;
	isProjectTrusted?: () => boolean;
	ui: { select(title: string, options: string[]): Promise<string | undefined> };
	sessionManager: {
		getSessionId?: () => string | null | undefined;
		getBranch(): { customType?: string; data?: unknown }[];
	};
}

/** The `details` fields read from knowledge tool results; tools emit open JSON. */
export interface KnowledgeToolDetails {
	id?: string;
	status?: string;
	path?: string;
	project?: string;
	note?: string;
	knowledge_status?: string;
	summary_saved?: boolean;
	obsidian_note?: string;
	run?: string;
	evidence_gate?: { answerable?: boolean; reuse_count: number };
}

/** research_summarize_run arguments read here, assumed strings per that host tool's schema. */
export interface KnowledgeToolArgs {
	summary_markdown?: string;
	result_slug?: string;
	run_dir?: string;
}

export interface KnowledgeToolEvent {
	toolCallId: string;
	toolName: string;
	args?: KnowledgeToolArgs;
	isError?: boolean;
	result?: { content?: readonly FlowEventContent[]; details?: KnowledgeToolDetails };
}

export interface WikiProposalInput {
	path?: string;
	title?: string;
	markdown?: string;
	rationale?: string;
	source_paths?: readonly unknown[];
}

/** Host delivery contracts are opaque `unknown`; only their optional guidance is read. */
type KnowledgeDeliveryLookup = (
	prompt: string | undefined,
	options?: Record<string, unknown>,
) => { guidance?: string } | null | undefined;

// core/specialists.ts and core/topic-memory.ts are still type-unchecked (core half of T639):
// their defaulted options infer `never[]`/`null`, so sessions read wider views of the ports.
type SpecialistFactory = KnowledgeInterfaceDependencies["specialists"]["createKnowledgeSpecialists"];
type TopicMemoryFactory = KnowledgeInterfaceDependencies["topics"]["createTopicMemory"];
type Specialists = ReturnType<SpecialistFactory>;
type TopicMemory = ReturnType<TopicMemoryFactory>;
export interface KnowledgeSpecialists extends Omit<Specialists, "run"> {
	run(
		ctx: KnowledgeHookContext,
		role: string,
		input: {
			task?: string;
			sourcePaths?: readonly unknown[];
			sourceHashes?: readonly unknown[];
			summary?: string;
			automatic?: boolean;
			targetPath?: string | null;
		},
	): ReturnType<Specialists["run"]>;
}
export interface KnowledgeTopicMemory extends Omit<TopicMemory, "link" | "record"> {
	link(
		topicId: string,
		refs: { proposalIds?: string[]; artifacts?: string[] },
	): ReturnType<TopicMemory["link"]>;
	record(input: unknown, expectedRevision?: number): ReturnType<TopicMemory["record"]>;
}
// core/service.ts is still type-unchecked too: read()'s `expectedHash = null` default infers `null`.
type ServiceFactory = KnowledgeInterfaceDependencies["services"]["getKnowledgeService"];
export interface KnowledgeServicePort extends Omit<KnowledgeService, "read"> {
	read(
		ticket: string,
		cwd: string,
		options: { path: string; startLine?: number; maxChars?: number; expectedHash?: string | null },
	): ReturnType<KnowledgeService["read"]>;
}
type KnowledgeServiceFactory = (...args: Parameters<ServiceFactory>) => Promise<KnowledgeServicePort>;
// core/publication.ts likewise infers `null` for every defaulted publication port.
type PublicationFactory = KnowledgeInterfaceDependencies["publication"]["registerAnswerPublication"];
interface AnswerPublicationOptions {
	runtime?: unknown;
	getCurrent(ctx: KnowledgeHookContext): unknown;
	evidenceOnly?: boolean;
	getDeliveryFooter?: () => string | null;
	getTaskFeedback?: () => unknown;
	getTaskRuntime?: () => unknown;
	getMetacognition?: (ctx: KnowledgeHookContext, turn: { metacognition?: unknown } | null) => unknown;
}

export type KnowledgeInterfaceApiDependencies = Omit<KnowledgeInterfaceDependencies, "ui" | "config"> & {
	// 0.2 and unmanaged hosts pass the full config port and no `available`.
	config: KnowledgeInterfaceDependencies["config"] & Partial<Pick<KnowledgeConfigApi, "knowledgeDirectory">>;
	ui: Pick<
		KnowledgeInterfaceDependencies["ui"],
		| "beginKnowledgeFlow"
		| "invalidateKnowledgeUi"
		| "noteKnowledgeOperation"
		| "noteKnowledgeRead"
		| "noteKnowledgeSearch"
		| "notifyKnowledgeUi"
		| "requestWikiReviewUi"
		| "updateKnowledgeFlow"
	>;
};

export type KnowledgeInterfaceApi = ReturnType<typeof resolveKnowledgeInterfaceApi>;
type WikiPorts = KnowledgeInterfaceApiDependencies["wiki"];
type ReviewPorts = Pick<WikiPorts, "previewWikiProposal"> & {
	getKnowledgeService: KnowledgeServiceFactory;
	currentProject: typeof compatibilityProject;
};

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
export function wikiProposalCard(event: KnowledgeToolEvent) {
	const d: KnowledgeToolDetails = event.result?.details || {};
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
export function explainerCard(event: KnowledgeToolEvent) {
	const d: KnowledgeToolDetails = event.result?.details || {};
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
	dependencies: KnowledgeInterfaceApiDependencies,
	initialHost: KnowledgeExtensionHost,
	legacyRuntimeHandshake: boolean,
) {
	const { publishExplainer, deliveryContract } = dependencies.host;
	const { readKnowledgeBinding, withKnowledgeBinding } = dependencies.config;
	const ui = dependencies.ui;
	const wiki = dependencies.wiki;
	const defaultHost: KnowledgeExtensionHost = {};
	const hostRef = { current: initialHost };
	const core = widenedCorePorts(dependencies);
	const api = {
		legacyRuntimeHandshake,
		session: dependencies.session,
		publishExplainer,
		// Pi may omit a start prompt; the host lookup still receives the raw value.
		deliveryContract: deliveryContract as KnowledgeDeliveryLookup,
		readKnowledgeBinding,
		withKnowledgeBinding,
		knowledgeAvailable: dependencies.available ?? configuredAvailability(dependencies.config),
		currentProject: dependencies.project ?? compatibilityProject,
		getKnowledgeService: core.getKnowledgeService,
		registerAnswerPublication: core.registerAnswerPublication,
		saveSpecialistExplainer: dependencies.delivery.saveSpecialistExplainer,
		createKnowledgeSpecialists: core.createKnowledgeSpecialists,
		createTopicMemory: core.createTopicMemory,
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
		registerTool(pi: KnowledgePi, definition: unknown): void {
			const register = hostRef.current.registerTool;
			if (register) register(pi, definition);
			else pi.registerTool(definition);
		},
	};
	return Object.assign(api, {
		stageWikiUpdate: (service: KnowledgeServicePort, ticket: string, cwd: string, input: WikiProposalInput) =>
			stageWikiUpdate(api, service, ticket, cwd, input),
		registerWikiReviewAcceptance: () => createWikiReviewAcceptance(api),
	});
}

/** The type-unchecked core ports, read through the wider views declared above. */
function widenedCorePorts(dependencies: KnowledgeInterfaceApiDependencies) {
	return {
		getKnowledgeService: dependencies.services.getKnowledgeService,
		registerAnswerPublication: dependencies.publication.registerAnswerPublication as (
			pi: KnowledgePi,
			options: AnswerPublicationOptions,
		) => ReturnType<PublicationFactory>,
		createKnowledgeSpecialists: dependencies.specialists.createKnowledgeSpecialists as (
			...args: Parameters<SpecialistFactory>
		) => KnowledgeSpecialists,
		createTopicMemory: dependencies.topics.createTopicMemory as (
			...args: Parameters<TopicMemoryFactory>
		) => KnowledgeTopicMemory,
	};
}

/** Without an explicit `available` port the full config port decides; a missing config port raises an explicit TypeError instead of the native "is not a function" error. */
function configuredAvailability(config: KnowledgeInterfaceApiDependencies["config"]): () => boolean {
	return () => {
		if (!config.knowledgeDirectory) throw new TypeError("config.knowledgeDirectory is not a function");
		return Boolean(config.knowledgeDirectory());
	};
}

/**
 * 暂存 Wiki 候选后立即尝试自动应用（自动审核模式）：新页面或 Agent 自己生成过的页面直接入库，
 * 已有人工内容或严格审核模式保持 pending，交给 Wiki 审核页。
 */
async function stageWikiUpdate(
	api: Pick<WikiPorts, "stageWikiProposal" | "autoApplyWikiProposal">,
	service: KnowledgeServicePort,
	ticket: string,
	cwd: string,
	input: WikiProposalInput,
) {
	const staged = await api.stageWikiProposal(service, ticket, cwd, input);
	const applied = await api.autoApplyWikiProposal(service, staged.id, staged.project, staged.proposalHash);
	if (applied.status !== "applied") return { ...staged, pendingReason: applied.reason };
	return { ...staged, ...applied, status: "applied", vaultWritten: true };
}

/** A review that cannot be read back stays unresolved; the verifier never invents a status. */
async function resolveWikiReview(
	api: ReviewPorts,
	review: { id: string; project?: string },
	{ cwd }: { cwd: string },
) {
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
function createWikiReviewAcceptance(api: ReviewPorts) {
	return {
		evidenceKind: "wiki-applied",
		operationVerifier: "wiki-review-record-not-scientific-proof",
		label: () => "Wiki 更新经你在审阅页确认",
		acknowledgeError: {
			code: "wiki-review-required",
			message: "Use the existing Wiki review entry; task cards cannot approve live Wiki.",
		},
		observe: (
			event: { toolName?: unknown },
			details: { id?: unknown; project?: unknown } | null | undefined,
		) =>
			event.toolName === "research_propose_wiki_update" && details?.id
				? { id: String(details.id), ...(details.project ? { project: String(details.project) } : {}) }
				: null,
		resolve: (review: { id: string; project?: string }, context: { cwd: string }) =>
			resolveWikiReview(api, review, context),
		pending: () => ({
			reason: "Wiki 上的修改还没经过你审阅通过",
			next: "去 Wiki 审阅页看一下这次改了什么，通过或打回都在那里操作",
		}),
	};
}
