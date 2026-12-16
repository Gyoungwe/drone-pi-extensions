import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { discoverBots } from "../discovery.js";
import { getPiBotsPaths } from "../paths.js";
import { openPlanDb, type PlanDb } from "../swarm/plan-db.js";
import { buildPlanSnapshot, type PlanSnapshot } from "../swarm/scheduler-ops.js";
import { resolveResearchPlanCallerAccess } from "../swarm/tool-auth.js";
import {
	buildSwarmCoordinatorPrompt,
	buildSwarmHandoffPrompt,
	buildSwarmRecoverPrompt,
	formatSwarmHelpText,
	formatSwarmStatusReport,
} from "./swarm-prompt.js";

export const SWARM_COMMAND_NAME = "swarm";

export const SWARM_COMMAND_DESCRIPTION =
	"发起或管理多 Bot 科研协作（研究工单账本：/swarm <研究目标 | status | recover | handoff | help>）";

export interface SwarmCommandOptions {
	readonly db?: PlanDb;
	readonly agentDir?: string;
	readonly readOnly?: boolean;
}

export type ParsedSwarmCommand =
	| { readonly kind: "help" }
	| { readonly kind: "status"; readonly planId?: string }
	| { readonly kind: "recover"; readonly planId?: string }
	| { readonly kind: "handoff"; readonly planId?: string }
	| { readonly kind: "start"; readonly goal: string };

export function parseSwarmCommandArgs(args: string): ParsedSwarmCommand {
	const trimmed = args.trim();
	if (!trimmed) return { kind: "help" };
	const tokens = trimmed.split(/\s+/u).filter(Boolean);
	const head = (tokens[0] ?? "").toLowerCase();
	const second = tokens[1]?.trim() || undefined;
	if (head === "help" || head === "-h" || head === "--help") return { kind: "help" };
	if (head === "status" || head === "list") return { kind: "status", planId: second };
	if (head === "recover" || head === "resume") return { kind: "recover", planId: second };
	if (head === "handoff") return { kind: "handoff", planId: second };
	return { kind: "start", goal: trimmed };
}

function notify(
	ctx: ExtensionCommandContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
}

function checkSwarmWriteAccess(
	ctx: ExtensionCommandContext,
	action: "start" | "recover" | "handoff",
	readOnly?: boolean,
): string | undefined {
	const access = resolveResearchPlanCallerAccess(ctx);
	if (readOnly) {
		return `已拒绝（Blocked）：当前只读模式禁止执行 /swarm ${action}。`;
	}
	if (access.isChild) {
		return `已拒绝（Blocked）：子会话（child/subagent session "${access.callerBotId}"）不能执行 /swarm ${action}，请在主会话中发起。`;
	}
	if (access.isTainted) {
		return `已拒绝（Blocked）：受污染会话（tainted session "${access.callerBotId}"）不能执行 /swarm ${action}。`;
	}
	if (access.isReadOnly) {
		return `已拒绝（Blocked）：只读 Bot（read-only bot "${access.callerBotId}"）不能执行 /swarm ${action}。`;
	}
	return undefined;
}

function hasExistingPlanLedger(agentDir?: string): boolean {
	const { dataDir } = getPiBotsPaths(agentDir);
	return existsSync(join(dataDir, "plans.sqlite")) || existsSync(join(dataDir, "plans-ledger.json"));
}

function readPlanSnapshots(options: SwarmCommandOptions, viewerId: string, planId?: string): PlanSnapshot[] {
	if (!options.db && !hasExistingPlanLedger(options.agentDir)) return [];
	const owned = !options.db;
	const db = options.db ?? openPlanDb({ agentDir: options.agentDir });
	try {
		if (planId) {
			const plan = db.getPlan(planId);
			if (!plan) return [];
			return [buildPlanSnapshot(plan, db.listTickets(plan.planId), db.listDeliveries(plan.planId), viewerId)];
		}
		return db
			.listPlans()
			.map((plan) =>
				buildPlanSnapshot(plan, db.listTickets(plan.planId), db.listDeliveries(plan.planId), viewerId),
			);
	} finally {
		if (owned) db.close();
	}
}

async function handleSwarmStart(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	goal: string,
	options: SwarmCommandOptions,
): Promise<void> {
	const blocked = checkSwarmWriteAccess(ctx, "start", options.readOnly);
	if (blocked) {
		notify(ctx, blocked, "error");
		return;
	}
	const bots = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		agentDir: options.agentDir,
		events: pi.events,
	});
	const prompt = buildSwarmCoordinatorPrompt({ goal, bots, cwd: ctx.cwd });
	pi.sendUserMessage(prompt, { expandPromptTemplates: false });
}

function handleSwarmStatus(
	ctx: ExtensionCommandContext,
	options: SwarmCommandOptions,
	planId?: string,
): void {
	const access = resolveResearchPlanCallerAccess(ctx);
	const snapshots = readPlanSnapshots(options, access.callerBotId, planId);
	const report = formatSwarmStatusReport(snapshots, planId);
	notify(ctx, report, "info");
}

function handleSwarmRecover(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	options: SwarmCommandOptions,
	planId?: string,
): void {
	const blocked = checkSwarmWriteAccess(ctx, "recover", options.readOnly);
	if (blocked) {
		notify(ctx, blocked, "error");
		return;
	}
	pi.sendUserMessage(buildSwarmRecoverPrompt(planId), { expandPromptTemplates: false });
}

function handleSwarmHandoff(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	options: SwarmCommandOptions,
	planId?: string,
): void {
	const blocked = checkSwarmWriteAccess(ctx, "handoff", options.readOnly);
	if (blocked) {
		notify(ctx, blocked, "error");
		return;
	}
	pi.sendUserMessage(buildSwarmHandoffPrompt(planId), { expandPromptTemplates: false });
}

function handleSwarmHelp(ctx: ExtensionCommandContext, options: SwarmCommandOptions): void {
	const access = resolveResearchPlanCallerAccess(ctx);
	const activeCount = readPlanSnapshots(options, access.callerBotId).filter(
		(snapshot) => snapshot.plan.status === "active",
	).length;
	notify(ctx, formatSwarmHelpText(activeCount), "info");
}

export function registerSwarmCommand(pi: ExtensionAPI, options: SwarmCommandOptions = {}): void {
	pi.registerCommand(SWARM_COMMAND_NAME, {
		description: SWARM_COMMAND_DESCRIPTION,
		handler: async (args, ctx) => {
			const parsed = parseSwarmCommandArgs(args);
			if (parsed.kind === "help") {
				handleSwarmHelp(ctx, options);
				return;
			}
			if (parsed.kind === "status") {
				handleSwarmStatus(ctx, options, parsed.planId);
				return;
			}
			if (parsed.kind === "recover") {
				handleSwarmRecover(pi, ctx, options, parsed.planId);
				return;
			}
			if (parsed.kind === "handoff") {
				handleSwarmHandoff(pi, ctx, options, parsed.planId);
				return;
			}
			await handleSwarmStart(pi, ctx, parsed.goal, options);
		},
	});
}
