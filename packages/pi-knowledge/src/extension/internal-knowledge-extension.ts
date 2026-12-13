import type { KnowledgeConfigApi } from "../core/config.js";
import type { currentProject } from "../core/extension-helpers.js";
import type { KnowledgeExtensionHost } from "../core/knowledge-runtime.js";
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
import { prepare } from "./knowledge-interface-turn.js";
import { wikiWriteTools } from "./knowledge-interface-wiki-tools.js";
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

/** Registers the read side on `pi` and returns the session handle, write tools and review command. */
export function createKnowledgeInterface(
	dependencies: KnowledgeInterfaceDependencies,
	initialHost: KnowledgeExtensionHost = {},
) {
	const api = resolveKnowledgeInterfaceApi(dependencies, initialHost);
	function registerKnowledgeInterface(pi: unknown, { readOnly = false }: KnowledgeInterfaceOptions = {}) {
		const isReadOnly = typeof readOnly === "function" ? readOnly : () => readOnly;
		const base = registerSessionBase(api, pi, isReadOnly);
		if (!api.knowledgeAvailable())
			return { ...unavailableSession(base), writeTools: [], commands: [], prepare: async () => null };
		const session = createSessionState(api, pi, base, isReadOnly);
		registerTurnObservers(session);
		registerReadTools(session);
		return {
			...sessionHandle(session, registerLifecycleHooks(session)),
			writeTools: [...topicWriteTools(session), ...wikiWriteTools(session)],
			commands: [reviewCommand(session)],
			prepare: (ctx: unknown) => prepare(session, ctx as never),
		};
	}
	return {
		configureKnowledgeExtensionHost: api.configureKnowledgeExtensionHost,
		LOCAL_FIRST_GUIDANCE,
		registerKnowledgeInterface,
	};
}

export { LOCAL_FIRST_GUIDANCE };
