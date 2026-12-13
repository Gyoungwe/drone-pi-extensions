import { Worker } from "node:worker_threads";
import { currentProject, result } from "../core/extension-helpers.js";
import type { KnowledgeRuntime } from "../core/knowledge-runtime.js";
import { createKnowledgeNativeAdapter } from "../core/native-session-lifecycle.js";
import { createKnowledgeSessionServices } from "../core/session-services.js";
import { unconfiguredHint } from "../core/settings.js";
import { createPiSpecialistRunner } from "../core/specialist-pi-model.js";
import { getWorkspaceFallbackStatus } from "../core/workspace-fallback-vault.js";
import { createCategoryManageTool, summarizeCategoriesForStatus } from "./category-tools.js";
import { healthRequest } from "./health-tool.js";
import { createKnowledgeInterface } from "./internal-knowledge-extension.js";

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

function registerNativeStatusTools(
	pi: any,
	owner: KnowledgeSessionOwner,
	prepareSession: (ctx: any) => Promise<unknown>,
	projectFor = currentProject,
): void {
	const { readKnowledgeBinding } = owner.config;
	pi.registerTool({
		name: "knowledge_status",
		label: "Obsidian · 知识库状态与导航",
		description:
			"Report bound Vault status, index coverage, categories, and pending reviews (default action=status), read Vault navigation (action=prepare), or run health check (action=health).（查询知识库状态/目录导航/健康检查）",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["status", "prepare", "health"] },
				mode: { type: "string", enum: ["inventory", "details"] },
				category: { type: "string" },
				limit: { type: "integer", minimum: 1, maximum: 200 },
				cursor: { type: "integer", minimum: 0 },
			},
		},
		async execute(_id: string, params: any, _signal: AbortSignal, _update: unknown, ctx: any) {
			const action = params?.action === undefined ? "status" : params.action;
			if (action === "prepare") return result(await prepareSession(ctx));
			if (action === "health") {
				const local = await localService(owner, ctx, "", projectFor);
				if (!local) return result({ status: "unconfigured", hint: unconfiguredHint() });
				await local.service.request("reconcile");
				const { op, args } = healthRequest(params ?? {}, local.project);
				return result(await local.service.request(op, args));
			}
			if (action !== "status") throw new Error(`Unsupported knowledge_status action: ${String(action)}`);
			const cwd = String(ctx?.cwd || process.cwd());
			const binding = await readKnowledgeBinding();
			if (!binding) {
				const fallback = await getWorkspaceFallbackStatus(cwd, ctx);
				if (fallback) return result(fallback);
				return result({
					status: "unconfigured",
					bound: false,
					scope: "application",
					hint: unconfiguredHint(),
					revision: 0,
				});
			}
			const local = await localService(owner, ctx, "", projectFor);
			if (!local) {
				const fallback = await getWorkspaceFallbackStatus(cwd, ctx);
				if (fallback) return result(fallback);
				return result({
					status: "unconfigured",
					bound: false,
					scope: "application",
					hint: unconfiguredHint(),
					revision: binding.revision,
				});
			}
			const [index, categoryView, jobs] = await Promise.all([
				local.service.request("status"),
				local.service.request("categories", { project: local.project }),
				local.service.request("jobs", { project: local.project }),
			]);
			return result({
				status: "configured",
				bound: true,
				scope: "application",
				vault: binding.vault,
				project: local.project,
				revision: Number(index?.revision ?? binding.revision ?? 0),
				index,
				categories: summarizeCategoriesForStatus(categoryView),
				...(jobs && typeof jobs === "object" ? jobs : {}),
			});
		},
	});

	pi.registerCommand?.("pi-knowledge-init", {
		description: "Show how to configure the pi-knowledge Vault directory",
		handler: async (_args: unknown, ctx: any) => {
			const binding = await readKnowledgeBinding({ fresh: true });
			const text = binding ? `Knowledge Vault: ${binding.vault}` : unconfiguredHint();
			await ctx?.ui?.notify?.(text, binding ? "info" : "warning");
		},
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
			const session = knowledge.registerKnowledgeInterface(pi, { readOnly: () => !owner.writer.current() });
			registerNativeStatusTools(pi, { ...owner, services }, session.prepare);
			cleanup = session.dispose;
			const sessionOwner = { ...owner, services };
			writes.tools = [
				...session.writeTools,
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
