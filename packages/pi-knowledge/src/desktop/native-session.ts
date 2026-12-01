import type { PluginNativeSession } from "@gyoungwe/plugin-api/native";
import type {
	PluginNativeSessionFacts,
	PluginRuntimeCapabilities,
	PluginRuntimeFactoryContext,
} from "@gyoungwe/plugin-api/runtime";
import type { KnowledgeBinding } from "../core/config.js";
import type { createKnowledgeSpecialistHost } from "../core/specialist-host.js";
import { createManagedNativeSession, type KnowledgeSessionOwner } from "../extension/knowledge-extension.js";
import { registerDesktopKnowledgeNativeReadTools } from "./native.js";
import { createManagedKnowledgeSessionPorts } from "./session-ports.js";
import { createBrokerKnowledgeSpecialist } from "./specialist-model.js";
import type { KnowledgeTidy } from "./tidy-service.js";

interface KnowledgeNativeSessionOptions {
	context: PluginRuntimeFactoryContext;
	owner: KnowledgeSessionOwner;
	specialists: ReturnType<typeof createKnowledgeSpecialistHost>;
	tidy: KnowledgeTidy;
	readKnowledgeBinding: () => Promise<KnowledgeBinding | null>;
	projectFor: (capabilities: PluginRuntimeCapabilities, workspace: string | null) => Promise<string | null>;
}

type ManagedSessionComposition = Parameters<typeof createManagedNativeSession>[1];

/** Every tool the read-only knowledge interface registers in a child session; none of them writes. */
const CHILD_READ_TOOLS = [
	"knowledge_status",
	"knowledge_search",
	"knowledge_health_check",
	"knowledge_tidy_plan",
	"research_check_answer",
	"research_knowledge_status",
	"research_prepare_knowledge",
	"research_read_knowledge",
	"research_restore_evidence",
	"research_resume_topic",
	"research_search_explainers",
	"research_search_knowledge",
	"research_task_status",
	"research_topics",
	"research_wiki_review_status",
] as const;

/**
 * Hooks that only read the binding and the Vault (through the index resource) and update
 * in-memory UI state. Undeclared hooks default to write and prompt on every SDK event.
 */
const READ_EVENTS = [
	"session_start",
	"session_tree",
	"before_agent_start",
	"message_start",
	"tool_execution_start",
	"tool_result",
] as const;

/**
 * Every hook the knowledge interface registers. context may run the specialist model and
 * tool_execution_end records topic memory, archives explainers and stages Wiki candidates, so
 * the primary session leaves them at the host's write default.
 */
const CHILD_SESSION_EVENTS = [...READ_EVENTS, "context", "tool_execution_end"] as const;

const readEffects = (names: readonly string[]) =>
	Object.fromEntries(names.map((name) => [name, "read" as const]));

export function createKnowledgeNativeSessionFactory(options: KnowledgeNativeSessionOptions) {
	const { context, owner, projectFor, tidy } = options;
	return async (facts?: PluginNativeSessionFacts): Promise<PluginNativeSession> => {
		const sessionPorts = createManagedKnowledgeSessionPorts(context.capabilities);
		const composition: ManagedSessionComposition = {
			session: sessionPorts.ports,
			registerReadTools: (pi) =>
				registerDesktopKnowledgeNativeReadTools(
					pi,
					owner,
					(native: { cwd: string }) => projectFor(context.capabilities, native.cwd),
					// The read-only bot previews a plan; only the primary session stages one (private state).
					{ service: tidy, staging: facts?.kind !== "child" },
				),
			project: async (cwd: string) => {
				const project = await projectFor(context.capabilities, cwd);
				// A session cwd always exists, so null means the host did not grant the project directory.
				if (project === null)
					throw new Error(
						"Project directory is not authorized for pi-knowledge; knowledge_search still covers the shared Vault",
					);
				return project;
			},
		};

		if (facts?.kind === "child") return createChildSession(options, composition, facts);
		return createPrimarySession(options, composition);
	};
}

function createChildSession(
	{ owner, readKnowledgeBinding }: KnowledgeNativeSessionOptions,
	composition: ManagedSessionComposition,
	facts: Extract<PluginNativeSessionFacts, { kind: "child" }>,
): PluginNativeSession {
	// The host fact is not a grant. "none" never touches the Vault binding. "read" offers the
	// read-only interface, and every call re-reads this package's own subagent policy with the
	// live caller the host supplies at that moment (none exists while the session is created).
	const readable = facts.files === "read";
	const child = createManagedNativeSession(owner, {
		...composition,
		child: readable ? "read" : "evidence",
		childReadAllowed: async () => (await readKnowledgeBinding())?.subagentPolicy === "read-local",
	});
	if (!child.projection) throw new Error("Knowledge child session requires its publication projection");
	const session: PluginNativeSession = {
		...child,
		// A child's answers only take the evidence-only path (label, no task report), so its
		// finalizer runs with read capabilities; any write it attempted would fail at the broker.
		projection: { ...child.projection, finalizeEffect: "read" },
		toolEffects: readable ? readEffects(CHILD_READ_TOOLS) : {},
		// A child is read-only: its hooks get read capabilities only, so any write attempt fails at the broker.
		eventEffects: readEffects(CHILD_SESSION_EVENTS),
		commandEffects: {},
	};
	return session;
}

function createPrimarySession(
	options: KnowledgeNativeSessionOptions,
	composition: ManagedSessionComposition,
): PluginNativeSession {
	const { context, owner, specialists } = options;
	const native = createManagedNativeSession(owner, composition);
	let unregister: (() => void) | undefined;
	return {
		...native,
		toolEffects: {
			...readEffects(["knowledge_status", "knowledge_search", "knowledge_health_check"]),
			// Stages a plan in plugin-private state only (approval "own"); it never writes the Vault.
			knowledge_tidy_plan: "write",
		},
		eventEffects: readEffects(READ_EVENTS),
		commandEffects: {
			"obsidian-review": "write",
		},
		async extension(pi) {
			await native.extension(pi);
			pi.on("session_start", (_event, caller) => {
				unregister = specialists.registerKnowledgeSpecialistHost(
					caller.sessionManager.getSessionId(),
					createBrokerKnowledgeSpecialist(context.capabilities),
				);
			});
		},
		async dispose() {
			unregister?.();
			await native.dispose();
		},
	};
}
