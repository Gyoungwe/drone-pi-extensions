import type { KnowledgeConfigApi } from "../core/config.js";
import type { currentProject } from "../core/extension-helpers.js";
import type { KnowledgeExtensionHost } from "../core/knowledge-runtime.js";
import type { createKnowledgePublication } from "../core/publication.js";
import type { KnowledgeRuntimeHost } from "../core/runtime-host.js";
import type { createKnowledgeServicePool } from "../core/service.js";
import type { createKnowledgeSpecialistTools } from "../core/specialists.js";
import type { createTopicMemoryApi } from "../core/topic-memory.js";
import type { createKnowledgeUi } from "../core/ui-state.js";
import type { createKnowledgeWikiReview } from "../core/wiki-review.js";
import { registerTurnObservers } from "./knowledge-interface-delivery.js";
import { registerLifecycleHooks, sessionHandle } from "./knowledge-interface-lifecycle.js";
import { registerReadTools } from "./knowledge-interface-read-tools.js";
import { reviewCommand } from "./knowledge-interface-review-command.js";
import {
	createSessionState,
	registerSessionBase,
	unavailableSession,
} from "./knowledge-interface-session.js";
import { LOCAL_FIRST_GUIDANCE, resolveKnowledgeInterfaceApi } from "./knowledge-interface-shared.js";
import { topicWriteTools } from "./knowledge-interface-topic-tools.js";
import { registerWikiReviewStatusTool, wikiWriteTools } from "./knowledge-interface-wiki-tools.js";
import type { KnowledgeWritePorts } from "./write-ports.js";

/** The slice of a Pi hook/tool context the interface reads. */
export interface KnowledgeSessionContext {
	readonly signal?: AbortSignal;
}

export interface KnowledgeInterfaceDependencies {
	host: Pick<KnowledgeRuntimeHost, "publishExplainer" | "deliveryContract">;
	config: Pick<KnowledgeConfigApi, "readKnowledgeBinding" | "withKnowledgeBinding">;
	available?: () => boolean;
	project?: typeof currentProject;
	services: Pick<ReturnType<typeof createKnowledgeServicePool>, "getKnowledgeService">;
	publication: ReturnType<typeof createKnowledgePublication>;
	delivery: Pick<KnowledgeWritePorts, "saveSpecialistExplainer">;
	specialists: Pick<ReturnType<typeof createKnowledgeSpecialistTools>, "createKnowledgeSpecialists">;
	topics: Pick<ReturnType<typeof createTopicMemoryApi>, "createTopicMemory">;
	ui: ReturnType<typeof createKnowledgeUi>;
	wiki: ReturnType<typeof createKnowledgeWikiReview>;
	/** Present when the full entry attached its writer; `runNavigationMaintenance` and tidy staging use it. */
	writer?: () => KnowledgeWritePorts;
}

export interface KnowledgeInterfaceOptions {
	/** True (or a live check) while no writer is attached: publication stays evidence-only. */
	readOnly?: boolean | (() => boolean);
}

/** The UI ports a session drives. */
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

/**
 * Registers the read side (read tools, hooks, Wiki review status) on `pi` and returns the session
 * handle plus the write tools and review command for the full entry to expose.
 * Registration order is observable: Pi runs hooks and lists tools in registration order.
 */
export function createKnowledgeInterface(
	dependencies: KnowledgeInterfaceDependencies,
	initialHost: KnowledgeExtensionHost = {},
) {
	const api = resolveKnowledgeInterfaceApi(dependencies, initialHost);
	function registerKnowledgeInterface(pi: unknown, { readOnly = false }: KnowledgeInterfaceOptions = {}) {
		const isReadOnly = typeof readOnly === "function" ? readOnly : () => readOnly;
		const base = registerSessionBase(api, pi, isReadOnly);
		if (!api.knowledgeAvailable()) return { ...unavailableSession(base), writeTools: [], commands: [] };
		const session = createSessionState(api, pi, base, isReadOnly);
		registerTurnObservers(session);
		registerReadTools(session);
		registerWikiReviewStatusTool(session);
		return {
			...sessionHandle(session, registerLifecycleHooks(session)),
			writeTools: [...topicWriteTools(session), ...wikiWriteTools(session)],
			commands: [reviewCommand(session)],
		};
	}
	return {
		configureKnowledgeExtensionHost: api.configureKnowledgeExtensionHost,
		LOCAL_FIRST_GUIDANCE,
		registerWikiReviewAcceptance: api.registerWikiReviewAcceptance,
		registerKnowledgeInterface,
	};
}

export { LOCAL_FIRST_GUIDANCE };
