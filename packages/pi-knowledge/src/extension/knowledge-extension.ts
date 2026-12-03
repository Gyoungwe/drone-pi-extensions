import { Worker } from "node:worker_threads";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CloudRequest } from "../cloud/cloud-service.js";
import { CLOUD_TOOL, executeCloudTool } from "../cloud/cloud-tool.js";
import { createKnowledgeConfigApi } from "../core/config.js";
import { currentProject, result } from "../core/extension-helpers.js";
import { createKnowledgeRuntime, type KnowledgeRuntime } from "../core/knowledge-runtime.js";
import { createKnowledgeNativeAdapter } from "../core/native-session-lifecycle.js";
import { createKnowledgePublication, createManagedKnowledgePublication } from "../core/publication.js";
import { createKnowledgeRuntimeHost } from "../core/runtime-host.js";
import { createKnowledgeSessionServices } from "../core/session-services.js";
import { knowledgeDataDirectory, UNCONFIGURED_HINT } from "../core/settings.js";
import { createPiSpecialistRunner } from "../core/specialist-pi-model.js";
import { healthRequest, registerHealthTool } from "./health-tool.js";
import {
	createKnowledgeInterface,
	type KnowledgeInterfaceSessionPorts,
	registerKnowledgeInterface,
	registerWikiReviewAcceptance,
} from "./internal-knowledge-extension.js";
import { registerTidyTool, stageLocalTidyPlan } from "./tidy-tool.js";

function configureWorker(owner: KnowledgeRuntime): void {
	owner.host.configureKnowledgeWorker((_requestedUrl, options) => {
		const workerUrl = new URL("../lib/knowledge/runtime/worker.mjs", import.meta.url);
		return new Worker(workerUrl, options as never);
	});
}

async function localService(owner: KnowledgeSessionOwner, ctx: any, query = "", projectFor = currentProject) {
	const { readKnowledgeBinding } = owner.config;
	const { getKnowledgeService } = owner.services;
	const binding = await readKnowledgeBinding();
	if (!binding) return null;
	const cwd = String(ctx?.cwd || process.cwd());
	const project = await projectFor(cwd, ctx);
	const service = await getKnowledgeService(binding);
	return { binding, cwd, project, service, query };
}

function registerNativeStatusTools(
	pi: any,
	owner: KnowledgeSessionOwner,
	projectFor = currentProject,
	session?: KnowledgeInterfaceSessionPorts,
): void {
	const { readKnowledgeBinding } = owner.config;
	pi.registerTool({
		name: "knowledge_status",
		label: "Knowledge status",
		drone: { readOnly: true, capabilities: ["knowledge"] },
		description: "Report whether the application knowledge Vault is configured.",
		parameters: { type: "object", properties: {} },
		async execute(_id: string, _params: unknown, _signal: AbortSignal, _update: unknown, ctx: any) {
			const binding = await readKnowledgeBinding();
			if (!binding) return result({ status: "unconfigured", hint: UNCONFIGURED_HINT, revision: 0 });
			const local = await localService(owner, ctx, "", projectFor);
			if (!local)
				return result({ status: "unconfigured", hint: UNCONFIGURED_HINT, revision: binding.revision });
			const index = await local.service.request("status");
			return result({
				status: "configured",
				vault: binding.vault,
				project: local.project,
				revision: Number(index?.revision ?? binding.revision ?? 0),
				index,
			});
		},
	});

	pi.registerTool({
		name: "knowledge_search",
		label: "Knowledge · local search",
		drone: { readOnly: true, recoverySafe: true, capabilities: ["knowledge"] },
		description: "Search the bound local knowledge Vault.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", minLength: 1 },
				limit: { type: "integer", minimum: 1, maximum: 12 },
			},
			required: ["query"],
		},
		async execute(_id: string, params: any, _signal: AbortSignal, _update: unknown, ctx: any) {
			const query = String(params?.query || "")
				.trim()
				.slice(0, 2_000);
			if (!query) throw new Error("query is required");
			const local = await localService(owner, ctx, query, projectFor);
			if (!local)
				return result({
					query,
					hits: [],
					local: { status: "unconfigured", hitCount: 0 },
					remoteFallback: { status: "blocked" },
				});
			const limit = Math.max(1, Math.min(12, Number(params?.limit) || 6));
			const found = await local.service.request("search", { query, project: local.project, limit });
			return result({
				query,
				hits: (found?.hits || []).slice(0, limit),
				local: {
					status: "searched",
					hitCount: found?.hits?.length || 0,
					revision: found?.revision ?? null,
					coverage: found?.coverage ?? null,
				},
				remoteFallback: { status: (found?.hits?.length || 0) < limit ? "prompt" : "not-needed" },
			});
		},
	});

	registerHealthTool(pi, async (input, ctx) => {
		const local = await localService(owner, ctx, "", projectFor);
		if (!local) return { status: "unconfigured", hint: UNCONFIGURED_HINT };
		await local.service.request("reconcile");
		const { op, args } = healthRequest(input, local.project);
		return local.service.request(op, args);
	});

	registerTidyTool(pi, true, async (input, ctx) => {
		const local = await localService(owner, ctx, "", projectFor);
		if (!local) return { status: "unconfigured", hint: UNCONFIGURED_HINT };
		await local.service.request("reconcile");
		const plan = await local.service.request("tidyPlan", { project: local.project, ...input });
		return stageLocalTidyPlan(local.binding.vaultId, plan);
	});

	pi.registerTool({
		...CLOUD_TOOL,
		execute: (_id: string, params: CloudRequest, signal: AbortSignal) =>
			executeCloudTool(
				{ config: owner.config, events: pi.events, settings: () => pi.getSettings() },
				params,
				signal,
			),
	});

	pi.registerCommand?.("pi-knowledge-init", {
		description: "Show how to configure the pi-knowledge Vault directory",
		handler: async (_args: unknown, ctx: any) => {
			const binding = await readKnowledgeBinding({ fresh: true });
			const text = binding ? `Knowledge Vault: ${binding.vault}` : UNCONFIGURED_HINT;
			if (session) await session.notify(text, ctx);
			// Pi's notify is synchronous; awaiting keeps a host-supplied async notifier inside the command.
			else await ctx?.ui?.notify?.(text, binding ? "info" : "warning");
		},
	});
}

export { createSpecialistBudget, decideSpecialistRun } from "../core/orchestration-policy.js";
export { registerKnowledgeInterface, registerWikiReviewAcceptance };

export type KnowledgeSessionOwner = Pick<
	KnowledgeRuntime,
	| "assertActive"
	| "run"
	| "attachSession"
	| "dispose"
	| "host"
	| "reviewPolicy"
	| "delivery"
	| "specialistTools"
	| "topics"
	| "ui"
	| "wiki"
	| "extensionHost"
> & {
	config: Pick<KnowledgeRuntime["config"], "readKnowledgeBinding" | "withKnowledgeBinding">;
	services: Pick<KnowledgeRuntime["services"], "getKnowledgeService">;
};
interface ManagedSessionComposition {
	readonly session: KnowledgeInterfaceSessionPorts;
	readonly project: typeof currentProject;
	readonly registerReadTools: (pi: any) => void;
	/**
	 * Host child session. "evidence": only label the child's answer as unverified material, without Vault
	 * tools. "read": the existing read-only interface (read tools, read-only specialists, evidence-only publication).
	 */
	readonly child?: "evidence" | "read";
	/**
	 * For a "read" child: this package's own policy, evaluated at each tool call and hook with the
	 * caller the host supplies then. The host's child fact is not a grant.
	 */
	readonly childReadAllowed?: () => Promise<boolean>;
}

const CHILD_READ_REFUSED =
	"This knowledge Vault does not allow subagent reads (its subagent policy is not read-local)";

/** A read child's tools refuse and its hooks stay inert unless the package policy allows reads right now. */
function childPolicyPi(pi: any, allowed: () => Promise<boolean>) {
	return new Proxy(pi, {
		get(target, property) {
			if (property === "registerTool")
				return (definition: any) =>
					target.registerTool({
						...definition,
						execute: async (...args: any[]) => {
							if (!(await allowed())) throw new Error(CHILD_READ_REFUSED);
							return definition.execute(...args);
						},
					});
			if (property === "on")
				return (name: string, handler: any) =>
					target.on(
						name,
						name === "session_shutdown"
							? handler
							: async (...args: any[]) => ((await allowed()) ? handler(...args) : undefined),
					);
			if (property === "registerCommand")
				return (name: string) => {
					throw new Error(`A read-only child session cannot register the ${name} command`);
				};
			return Reflect.get(target, property, target);
		},
	});
}

/** Adapt only our domain handlers, without pretending to implement the managed Pi context. */
function managedDomainPi(pi: any, session: KnowledgeInterfaceSessionPorts) {
	const contextFor = async (context: any) => {
		const facts = await session.inspect(context);
		return {
			cwd: context.cwd,
			signal: context.signal,
			hasUI: false,
			sessionManager: { getSessionId: () => context.sessionManager.getSessionId() },
			isProjectTrusted: () => facts.projectTrusted,
		};
	};
	return new Proxy(pi, {
		get(target, property) {
			if (property === "registerTool")
				return (definition: any) =>
					target.registerTool({
						...definition,
						execute: async (id: string, input: unknown, signal: AbortSignal, update: unknown, context: any) =>
							definition.execute(id, input, signal, update, await contextFor(context)),
					});
			if (property === "registerCommand")
				return (name: string, definition: any) =>
					target.registerCommand(name, {
						...definition,
						handler: async (args: string, context: any) =>
							definition.handler(args, await contextFor(context)),
					});
			if (property === "on")
				return (name: string, handler: any) =>
					target.on(
						name,
						name === "session_shutdown"
							? handler
							: async (event: unknown, context: any) => handler(event, await contextFor(context)),
					);
			return Reflect.get(target, property, target);
		},
	});
}

function composeNativeSession(owner: KnowledgeSessionOwner, managed?: ManagedSessionComposition) {
	owner.assertActive();
	const controller = new AbortController();
	const managedPublication = managed
		? createManagedKnowledgePublication(owner.ui, owner.reviewPolicy, controller.signal)
		: undefined;
	const publication =
		managedPublication ??
		createKnowledgePublication(
			owner.ui,
			owner.reviewPolicy,
			owner.config as KnowledgeRuntime["config"],
			controller.signal,
		);
	const services = createKnowledgeSessionServices(owner.services, controller.signal);
	const knowledge = createKnowledgeInterface(
		{
			host: owner.host,
			config: owner.config,
			services,
			publication,
			delivery: owner.delivery,
			specialists: owner.specialistTools,
			topics: owner.topics,
			ui: owner.ui,
			wiki: owner.wiki,
			...(managed ? { available: () => true, project: managed.project, session: managed.session } : {}),
		},
		owner.extensionHost,
	);
	let cleanup: (() => Promise<void>) | null = null;
	if (managed?.child === "read" && !managed.childReadAllowed)
		throw new Error("A read child session requires the package read policy");
	const adapter = createKnowledgeNativeAdapter(
		owner,
		controller,
		(sessionPi) => {
			const nativePi =
				managed?.child === "read" && managed.childReadAllowed
					? childPolicyPi(sessionPi, managed.childReadAllowed)
					: sessionPi;
			const pi = managed ? managedDomainPi(nativePi, managed.session) : nativePi;
			if (managed?.child === "evidence") {
				publication
					.registerAnswerPublication(pi, { getCurrent: () => null, evidenceOnly: true })
					.begin(false);
				return;
			}
			if (managed) managed.registerReadTools(nativePi);
			else registerNativeStatusTools(nativePi, { ...owner, services });
			const session = knowledge.registerKnowledgeInterface(pi, { readOnly: managed?.child === "read" });
			cleanup = session.dispose;
			pi.on("before_agent_start", (event: any, context: any) => session.beforeStart(event, context));
		},
		async () => {
			const results = await Promise.allSettled([services.dispose(), cleanup?.()]);
			const failures = results.filter(
				(result): result is PromiseRejectedResult => result.status === "rejected",
			);
			if (failures.length)
				throw new AggregateError(
					failures.map((result) => result.reason),
					"Knowledge session cleanup failed",
				);
		},
	);
	return {
		...adapter,
		publication,
		services,
		...(managedPublication ? { projection: managedPublication.projection } : {}),
	};
}

/** Official CLI keeps its real SDK context and hooks. */
export function createNativeSession(owner: KnowledgeRuntime) {
	return composeNativeSession(owner);
}

/** Specialists call the session's Pi model; one runner per live session. */
function registerSpecialistRunner(pi: any, owner: KnowledgeRuntime): void {
	let unregister: (() => void) | undefined;
	pi.on("session_start", (_event: unknown, ctx: any) => {
		unregister?.();
		unregister = owner.specialists.registerKnowledgeSpecialistHost(
			ctx.sessionManager.getSessionId(),
			createPiSpecialistRunner(ctx, () => owner.config.settings().specialistModel),
		);
	});
	pi.on("session_shutdown", () => unregister?.());
}

/** Desktop uses the same complete knowledge interface and publication algorithm in its actual package owner. */
export function createManagedNativeSession(
	owner: KnowledgeSessionOwner,
	composition: ManagedSessionComposition,
) {
	return composeNativeSession(owner, composition);
}

/** Official Pi factory shape; each registration receives a fresh session adapter. */
export function createNativeExtension(owner: KnowledgeRuntime) {
	return (pi: any): void => createNativeSession(owner).extension(pi);
}

/** CLI owns one runtime; Desktop supplies its managed owner to createNativeExtension. */
export default function registerPiKnowledge(pi: any): void {
	const config = createKnowledgeConfigApi(undefined, knowledgeDataDirectory(getAgentDir()), {
		settings: () => pi.getSettings(),
	});
	const owner = createKnowledgeRuntime(config, createKnowledgeRuntimeHost());
	configureWorker(owner);
	createNativeExtension(owner)(pi);
	registerSpecialistRunner(pi, owner);
	pi.on("session_shutdown", () => owner.dispose());
}
