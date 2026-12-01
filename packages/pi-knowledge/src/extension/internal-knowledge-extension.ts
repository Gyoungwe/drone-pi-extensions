import type { KnowledgeExtensionHost } from "@gyoungwe/plugin-api/knowledge";
import * as compatibilityConfig from "../core/config.js";
import type { currentProject as compatibilityProject } from "../core/extension-helpers.js";
import * as compatibilityPublication from "../core/publication.js";
import * as compatibilityHost from "../core/runtime-host.js";
import * as compatibilityServices from "../core/service.js";
import * as compatibilityDelivery from "../core/specialist-delivery.js";
import * as compatibilitySpecialists from "../core/specialists.js";
import * as compatibilityTopics from "../core/topic-memory.js";
import * as compatibilityUi from "../core/ui-state.js";
import * as compatibilityWiki from "../core/wiki-review.js";
import { registerTurnObservers } from "./knowledge-interface-delivery.js";
import { registerLifecycleHooks, sessionHandle } from "./knowledge-interface-lifecycle.js";
import { registerReadTools } from "./knowledge-interface-read-tools.js";
import { registerReviewCommand } from "./knowledge-interface-review-command.js";
import {
	attachLegacyRuntime,
	createSessionState,
	registerSessionBase,
	unavailableSession,
} from "./knowledge-interface-session.js";
import { LOCAL_FIRST_GUIDANCE, resolveKnowledgeInterfaceApi } from "./knowledge-interface-shared.js";
import { registerTopicWriteTools } from "./knowledge-interface-topic-tools.js";
import { registerWikiReviewStatusTool, registerWikiTools } from "./knowledge-interface-wiki-tools.js";

/** The slice of a host hook/tool context the session ports read; hosts pass their full context. */
export interface KnowledgeSessionContext {
	readonly signal?: AbortSignal;
}

export interface KnowledgeInterfaceSessionPorts {
	initialize(context: KnowledgeSessionContext): Promise<void>;
	inspect(
		context: KnowledgeSessionContext,
	): Promise<{ agentActive: boolean; projectTrusted: boolean; readOnly: boolean }>;
	/** A borrowed task journal or null; publication reads it structurally. */
	taskRuntime(): unknown;
	registerAcceptance(definition: unknown): () => void;
	readRecords(context: KnowledgeSessionContext): Promise<{
		state: "durable" | "deferred" | "needs-reopen";
		error: string | null;
		records: { type: string; data: unknown }[];
	}>;
	appendRecord(
		type: string,
		data: unknown,
		context: KnowledgeSessionContext,
	): Promise<{ durability: "durable" | "deferred" }>;
	select(title: string, options: string[], context: KnowledgeSessionContext): Promise<string | undefined>;
	notify(content: string, context: KnowledgeSessionContext): Promise<void>;
}

export interface KnowledgeInterfaceDependencies {
	host: Pick<compatibilityHost.KnowledgeRuntimeHost, "publishExplainer" | "deliveryContract">;
	config: Pick<compatibilityConfig.KnowledgeConfigApi, "readKnowledgeBinding" | "withKnowledgeBinding">;
	available?: () => boolean;
	project?: typeof compatibilityProject;
	session?: KnowledgeInterfaceSessionPorts;
	services: Pick<ReturnType<typeof compatibilityServices.createKnowledgeServicePool>, "getKnowledgeService">;
	publication: ReturnType<typeof compatibilityPublication.createKnowledgePublication>;
	delivery: Pick<typeof compatibilityDelivery, "saveSpecialistExplainer">;
	specialists: Pick<
		ReturnType<typeof compatibilitySpecialists.createKnowledgeSpecialistTools>,
		"createKnowledgeSpecialists"
	>;
	topics: Pick<typeof compatibilityTopics, "createTopicMemory">;
	ui: ReturnType<typeof compatibilityUi.createKnowledgeUi>;
	wiki: ReturnType<typeof compatibilityWiki.createKnowledgeWikiReview>;
}

export interface KnowledgeInterfaceOptions {
	readOnly?: boolean;
	runtime?: unknown;
}

/** The UI ports a session drives; the 0.2 module facade has no owner dispose or event bridge. */
type KnowledgeInterfaceUi = Pick<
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

function createKnowledgeInterfaceApi(
	dependencies: Omit<KnowledgeInterfaceDependencies, "ui"> & { ui: KnowledgeInterfaceUi },
	initialHost: KnowledgeExtensionHost,
	legacyRuntimeHandshake: boolean,
) {
	const api = resolveKnowledgeInterfaceApi(dependencies, initialHost, legacyRuntimeHandshake);
	// Registration order is observable: Pi runs hooks and lists tools in registration order.
	function registerKnowledgeInterface(
		pi: unknown,
		{ readOnly = false, runtime = null }: KnowledgeInterfaceOptions = {},
	) {
		const base = registerSessionBase(api, pi, readOnly);
		if (!api.knowledgeAvailable()) return unavailableSession(base);
		const session = createSessionState(api, pi, base, { readOnly, runtime });
		if (legacyRuntimeHandshake) attachLegacyRuntime(session);
		registerTurnObservers(session);
		registerReadTools(session);
		if (!readOnly) {
			registerTopicWriteTools(session);
			registerWikiTools(session);
			registerReviewCommand(session);
		} else registerWikiReviewStatusTool(session);
		return sessionHandle(session, registerLifecycleHooks(session));
	}
	return {
		configureKnowledgeExtensionHost: api.configureKnowledgeExtensionHost,
		LOCAL_FIRST_GUIDANCE,
		registerWikiReviewAcceptance: api.registerWikiReviewAcceptance,
		registerKnowledgeInterface,
	};
}

/** New adapters receive their session projection explicitly, without a shared runtime event. */
export function createKnowledgeInterface(
	dependencies: KnowledgeInterfaceDependencies,
	initialHost: KnowledgeExtensionHost = {},
) {
	return createKnowledgeInterfaceApi(dependencies, initialHost, false);
}

// pi-knowledge 0.2 compatibility; remove after host/native adapters share the
// explicit 0.3 owner and per-session publication APIs.
const compatibility = createKnowledgeInterfaceApi(
	{
		host: compatibilityHost,
		config: compatibilityConfig,
		services: compatibilityServices,
		publication: compatibilityPublication,
		delivery: compatibilityDelivery,
		specialists: compatibilitySpecialists,
		topics: compatibilityTopics,
		ui: compatibilityUi,
		wiki: compatibilityWiki,
	},
	{},
	true,
);
export const { configureKnowledgeExtensionHost, registerWikiReviewAcceptance, registerKnowledgeInterface } =
	compatibility;
export { LOCAL_FIRST_GUIDANCE };
