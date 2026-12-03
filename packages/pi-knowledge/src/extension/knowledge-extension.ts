import { Worker } from "node:worker_threads";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CloudRequest } from "../cloud/cloud-service.js";
import { CLOUD_TOOL, executeCloudTool } from "../cloud/cloud-tool.js";
import { createKnowledgeConfigApi } from "../core/config.js";
import { currentProject, result } from "../core/extension-helpers.js";
import { createKnowledgeRuntime, type KnowledgeRuntime } from "../core/knowledge-runtime.js";
import { createKnowledgeNativeAdapter } from "../core/native-session-lifecycle.js";
import { createKnowledgePublication } from "../core/publication.js";
import { createKnowledgeRuntimeHost } from "../core/runtime-host.js";
import { createKnowledgeSessionServices } from "../core/session-services.js";
import { knowledgeDataDirectory, UNCONFIGURED_HINT } from "../core/settings.js";
import { createPiSpecialistRunner } from "../core/specialist-pi-model.js";
import { healthRequest, registerHealthTool } from "./health-tool.js";
import {
	createKnowledgeInterface,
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

function registerNativeStatusTools(pi: any, owner: KnowledgeSessionOwner, projectFor = currentProject): void {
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
			// Pi's notify is synchronous; awaiting keeps an async test notifier inside the command.
			await ctx?.ui?.notify?.(text, binding ? "info" : "warning");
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
function composeNativeSession(owner: KnowledgeSessionOwner) {
	owner.assertActive();
	const controller = new AbortController();
	const publication = createKnowledgePublication(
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
		},
		owner.extensionHost,
	);
	let cleanup: (() => Promise<void>) | null = null;
	const adapter = createKnowledgeNativeAdapter(
		owner,
		controller,
		(pi) => {
			registerNativeStatusTools(pi, { ...owner, services });
			const session = knowledge.registerKnowledgeInterface(pi);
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
	return { ...adapter, publication, services };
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
