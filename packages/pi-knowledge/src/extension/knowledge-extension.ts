import { Worker } from "node:worker_threads";
import { currentProject, result } from "../core/extension-helpers.js";
import type { KnowledgeRuntime } from "../core/knowledge-runtime.js";
import { createKnowledgeNativeAdapter } from "../core/native-session-lifecycle.js";
import { createKnowledgeSessionServices } from "../core/session-services.js";
import { unconfiguredHint } from "../core/settings.js";
import { createPiSpecialistRunner } from "../core/specialist-pi-model.js";
import {
	getWorkspaceFallbackStatus,
	searchWorkspaceFallbackKnowledge,
} from "../core/workspace-fallback-vault.js";
import { createCategoryManageTool, summarizeCategoriesForStatus } from "./category-tools.js";
import { healthRequest, registerHealthTool } from "./health-tool.js";
import { createKnowledgeInterface } from "./internal-knowledge-extension.js";
import { tidyPlanTool } from "./tidy-tool.js";

export function configureWorker(owner: Pick<KnowledgeRuntime, "host">): void {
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
		description: "Report whether the application knowledge Vault is configured.（查询知识库绑定状态）",
		parameters: { type: "object", properties: {} },
		async execute(_id: string, _params: unknown, _signal: AbortSignal, _update: unknown, ctx: any) {
			const cwd = String(ctx?.cwd || process.cwd());
			const binding = await readKnowledgeBinding();
			if (!binding) {
				const fallback = await getWorkspaceFallbackStatus(cwd, ctx);
				if (fallback) return result(fallback);
				return result({ status: "unconfigured", hint: unconfiguredHint(), revision: 0 });
			}
			const local = await localService(owner, ctx, "", projectFor);
			if (!local) {
				const fallback = await getWorkspaceFallbackStatus(cwd, ctx);
				if (fallback) return result(fallback);
				return result({ status: "unconfigured", hint: unconfiguredHint(), revision: binding.revision });
			}
			const index = await local.service.request("status");
			const categoryView = await local.service.request("categories", { project: local.project });
			return result({
				status: "configured",
				vault: binding.vault,
				project: local.project,
				revision: Number(index?.revision ?? binding.revision ?? 0),
				index,
				categories: summarizeCategoriesForStatus(categoryView),
			});
		},
	});

	pi.registerTool({
		name: "knowledge_search",
		label: "Knowledge · local search",
		description: "Search the bound local knowledge Vault.（搜索知识库笔记）",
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
			const limit = Math.max(1, Math.min(12, Number(params?.limit) || 6));
			const local = await localService(owner, ctx, query, projectFor);
			if (!local) {
				const cwd = String(ctx?.cwd || process.cwd());
				const fallback = await searchWorkspaceFallbackKnowledge(cwd, ctx, query, limit);
				if (fallback) return result(fallback);
				return result({
					query,
					hits: [],
					local: { status: "unconfigured", hitCount: 0 },
					remoteFallback: { status: "blocked" },
				});
			}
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
		if (!local) return { status: "unconfigured", hint: unconfiguredHint() };
		await local.service.request("reconcile");
		const { op, args } = healthRequest(input, local.project);
		return local.service.request(op, args);
	});

	pi.registerCommand?.("pi-knowledge-init", {
		description: "Show how to configure the pi-knowledge Vault directory",
		handler: async (_args: unknown, ctx: any) => {
			const binding = await readKnowledgeBinding({ fresh: true });
			const text = binding ? `Knowledge Vault: ${binding.vault}` : unconfiguredHint();
			// Pi's notify is synchronous; awaiting keeps an async test notifier inside the command.
			await ctx?.ui?.notify?.(text, binding ? "info" : "warning");
		},
	});
}

/** Staging a tidy plan writes package state, so it runs through the full entry's writer. */
function tidyTool(owner: KnowledgeSessionOwner) {
	return tidyPlanTool(async (input, ctx) => {
		const local = await localService(owner, ctx);
		if (!local) return { status: "unconfigured", hint: unconfiguredHint() };
		await local.service.request("reconcile");
		const plan = await local.service.request("tidyPlan", { project: local.project, ...input });
		return owner.writer.require().stageTidyPlan(local.binding.vaultId, plan);
	});
}

export type KnowledgeSessionOwner = Pick<
	KnowledgeRuntime,
	| "assertActive"
	| "run"
	| "attachSession"
	| "dispose"
	| "host"
	| "delivery"
	| "specialistTools"
	| "topics"
	| "ui"
	| "wiki"
	| "extensionHost"
	| "writer"
> & {
	config: Pick<KnowledgeRuntime["config"], "readKnowledgeBinding" | "withKnowledgeBinding">;
	services: Pick<KnowledgeRuntime["services"], "getKnowledgeService">;
};
function composeNativeSession(owner: KnowledgeSessionOwner) {
	owner.assertActive();
	const controller = new AbortController();
	const services = createKnowledgeSessionServices(owner.services, controller.signal);
	const knowledge = createKnowledgeInterface(
		{
			host: owner.host,
			config: owner.config,
			services,
			delivery: owner.delivery,
			specialists: owner.specialistTools,
			topics: owner.topics,
			ui: owner.ui,
			wiki: owner.wiki,
			writer: () => owner.writer.require(),
		},
		owner.extensionHost,
	);
	let cleanup: (() => Promise<void>) | null = null;
	const writes: { tools: { name: string; execute: (...args: any[]) => unknown }[]; commands: any[] } = {
		tools: [],
		commands: [],
	};
	const adapter = createKnowledgeNativeAdapter(
		owner,
		controller,
		(pi) => {
			registerNativeStatusTools(pi, { ...owner, services });
			const session = knowledge.registerKnowledgeInterface(pi, { readOnly: () => !owner.writer.current() });
			cleanup = session.dispose;
			const sessionOwner = { ...owner, services };
			writes.tools = [
				...session.writeTools,
				tidyTool(sessionOwner),
				createCategoryManageTool((ctx) => localService(sessionOwner, ctx), owner.writer),
			];
			writes.commands = session.commands;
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
	/** Write tools and commands, wrapped so each call is tracked and revoked with this session. */
	const writeTool = (name: string) => {
		const tool = writes.tools.find((candidate) => candidate.name === name);
		if (!tool) throw new Error(`Unknown pi-knowledge write tool: ${name}`);
		return adapter.wrapTool(tool);
	};
	const command = (name: string) => {
		const found = writes.commands.find((candidate) => candidate.name === name);
		if (!found) throw new Error(`Unknown pi-knowledge command: ${name}`);
		return adapter.wrapCommand(found);
	};
	return { ...adapter, services, writeTool, command };
}

/** Official CLI keeps its real SDK context and hooks. */
export function createNativeSession(owner: KnowledgeRuntime) {
	return composeNativeSession(owner);
}

/** Specialists call the session's Pi model; one runner per live session. */
export function registerSpecialistRunner(pi: any, owner: KnowledgeRuntime): void {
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
