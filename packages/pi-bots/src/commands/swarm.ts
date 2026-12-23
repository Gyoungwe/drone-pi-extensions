import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { canonicalizePathSync, canonicalWorkspaceId } from "@gyoungwe/node-runtime/path-safety";
import { discoverBots } from "../discovery.js";
import { getPiBotsPaths } from "../paths.js";
import {
	DEFAULT_BUDGET_EXTENSION_TOKENS,
	extendRootBudget,
	MAX_BUDGET_EXTENSION_TOKENS,
} from "../runtime/budget-guard.js";
import { openPlanDb, type PlanDb } from "../swarm/plan-db.js";
import { buildPlanSnapshot, type PlanSnapshot } from "../swarm/scheduler-ops.js";
import { type RedactedBoardSnapshot, redactBoardSnapshot } from "../swarm/swarm-board-schema.js";
import { resolveResearchPlanCallerAccess } from "../swarm/tool-auth.js";
import {
	buildSwarmCoordinatorPrompt,
	buildSwarmHandoffPrompt,
	buildSwarmRecoverPrompt,
	formatSwarmHelpText,
	formatSwarmStatusReport,
	isValidSwarmPlanId,
	sanitizeSwarmText,
} from "./swarm-prompt.js";

export const SWARM_COMMAND_NAME = "swarm";

export const SWARM_COMMAND_DESCRIPTION =
	"发起或管理多 Bot 科研协作（研究工单账本：/swarm <研究目标 | status | budget +2m | recover | handoff | help>）";

export interface SwarmCommandOptions {
	readonly db?: PlanDb;
	readonly agentDir?: string;
	readonly readOnly?: boolean;
}

export type ParsedSwarmCommand =
	| { readonly kind: "help" }
	| { readonly kind: "status"; readonly planId?: string; readonly allProjects?: boolean }
	| {
			readonly kind: "budget";
			readonly deltaTokens?: number;
			readonly planId?: string;
			readonly rawArg?: string;
	  }
	| { readonly kind: "recover"; readonly planId?: string }
	| { readonly kind: "handoff"; readonly planId?: string }
	| { readonly kind: "start"; readonly goal: string };

function parseTokenDeltaArg(raw: string | undefined): number | undefined {
	if (!raw) return DEFAULT_BUDGET_EXTENSION_TOKENS;
	const match = /^\+?(\d+(?:\.\d+)?)([km])?$/iu.exec(raw.trim());
	if (!match) return undefined;
	const base = Number(match[1]);
	if (!Number.isFinite(base) || base <= 0) return undefined;
	const unit = match[2]?.toLowerCase();
	const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
	const value = Math.floor(base * mult);
	return Number.isSafeInteger(value) && value > 0 && value <= MAX_BUDGET_EXTENSION_TOKENS ? value : undefined;
}

export function parseSwarmCommandArgs(args: string): ParsedSwarmCommand {
	const trimmed = args.trim();
	if (!trimmed) return { kind: "help" };
	const rawHead = trimmed.split(/\s+/u).find(Boolean) ?? "";
	const head = rawHead.toLowerCase();
	const tail = trimmed.slice(rawHead.length).trim() || undefined;
	if (head === "help" || head === "-h" || head === "--help") return { kind: "help" };
	if (head === "status" || head === "list") {
		const words = tail?.split(/\s+/u) ?? [];
		const allProjects = words.some((w) => w === "--all" || w === "--all-projects");
		const planId = words.filter((w) => w !== "--all" && w !== "--all-projects").join(" ") || undefined;
		return { kind: "status", ...(planId ? { planId } : {}), ...(allProjects ? { allProjects } : {}) };
	}
	if (head === "budget") {
		const [amountArg, planId] = tail?.split(/\s+/u) ?? [];
		const deltaTokens = parseTokenDeltaArg(amountArg);
		return {
			kind: "budget",
			...(deltaTokens !== undefined ? { deltaTokens } : { rawArg: amountArg }),
			...(planId ? { planId } : {}),
		};
	}
	if (head === "recover" || head === "resume") return { kind: "recover", planId: tail };
	if (head === "handoff") return { kind: "handoff", planId: tail };
	return { kind: "start", goal: trimmed };
}

function notify(
	ctx: ExtensionCommandContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
}

function validateOptionalPlanId(ctx: ExtensionCommandContext, planId?: string): boolean {
	if (planId === undefined) return true;
	if (isValidSwarmPlanId(planId)) return true;
	notify(
		ctx,
		`无效的 planId "${sanitizeSwarmText(planId, 128, true)}"：仅允许字母、数字、点、下划线、冒号与连字符（1-128 字符，不含 ".." 或空白）。`,
		"error",
	);
	return false;
}

function resolveStatusViewer(ctx: ExtensionCommandContext): {
	readonly viewerId: string;
	readonly authorizedBlindViewerId?: string;
} {
	const sessionId = ctx.sessionManager?.getSessionId?.()?.trim();
	if (!sessionId) return { viewerId: "__anonymous__" };
	const access = resolveResearchPlanCallerAccess(ctx);
	const viewerId = access.callerBotId.trim() || "__anonymous__";
	return {
		viewerId,
		authorizedBlindViewerId: access.isChild ? access.callerBotId : undefined,
	};
}

function checkSwarmWriteAccess(
	ctx: ExtensionCommandContext,
	action: "start" | "recover" | "handoff" | "budget",
	readOnly?: boolean,
): string | undefined {
	if (readOnly) {
		return `已拒绝（Blocked）：当前只读模式禁止执行 /swarm ${action}。`;
	}
	const sessionId = ctx.sessionManager?.getSessionId?.()?.trim();
	if (!sessionId) {
		return `已拒绝（Blocked）：缺少有效会话身份，禁止执行 /swarm ${action}。`;
	}
	const access = resolveResearchPlanCallerAccess(ctx);
	if (access.isTainted) {
		return `已拒绝（Blocked）：受污染会话（tainted session "${access.callerBotId}"）不能执行 /swarm ${action}。`;
	}
	if (access.isChild) {
		return `已拒绝（Blocked）：子会话（child/subagent session "${access.callerBotId}"）不能执行 /swarm ${action}，请在主会话中发起。`;
	}
	if (access.isReadOnly) {
		return `已拒绝（Blocked）：只读 Bot（read-only bot "${access.callerBotId}"）不能执行 /swarm ${action}。`;
	}
	return undefined;
}

function dispatchSwarmUserMessage(pi: ExtensionAPI, ctx: ExtensionCommandContext, prompt: string): void {
	if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
		notify(ctx, "当前会话正在生成中，已将 /swarm 指令排队为 followUp，待本轮结束后自动执行。", "info");
	}
	pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: false });
}

function hasExistingPlanLedger(agentDir?: string): boolean {
	const { dataDir } = getPiBotsPaths(agentDir);
	return existsSync(join(dataDir, "plans.sqlite")) || existsSync(join(dataDir, "plans-ledger.json"));
}

function workspaceIdForCwd(cwd?: string): string | undefined {
	const trimmed = cwd?.trim();
	return trimmed ? canonicalWorkspaceId(canonicalizePathSync(trimmed)) : undefined;
}

/** Plans persist an already-canonical projectDir; legacy plans without one stay visible everywhere. */
function matchesProjectScope(
	planProjectDir: string | undefined,
	targetWorkspaceId: string | undefined,
): boolean {
	if (!targetWorkspaceId || !planProjectDir) return true;
	return canonicalWorkspaceId(planProjectDir) === targetWorkspaceId;
}

function readPlanStatusData(
	options: SwarmCommandOptions,
	viewerId: string,
	authorizedBlindViewerId: string | undefined,
	planId?: string,
	cwd?: string,
): { snapshots: PlanSnapshot[]; boardByPlanId: Map<string, RedactedBoardSnapshot> } {
	const boardByPlanId = new Map<string, RedactedBoardSnapshot>();
	if (!options.db && !hasExistingPlanLedger(options.agentDir)) return { snapshots: [], boardByPlanId };
	const effectiveViewerId = viewerId.trim() || "__anonymous__";
	const owned = !options.db;
	const db = options.db ?? openPlanDb({ agentDir: options.agentDir });
	try {
		const targetWorkspaceId = workspaceIdForCwd(cwd);
		const rawPlans = planId
			? [db.getPlan(planId)].filter((p): p is NonNullable<typeof p> => Boolean(p))
			: db.listPlans();
		const plans = rawPlans.filter((p) => matchesProjectScope(p.projectDir, targetWorkspaceId));
		const snapshots = plans.map((plan) => {
			const rawTickets = db.listTickets(plan.planId);
			boardByPlanId.set(
				plan.planId,
				redactBoardSnapshot(
					db.listMembers(plan.planId),
					db.listBoardPosts(plan.planId, { includeIsolated: true }),
					rawTickets,
					authorizedBlindViewerId,
				),
			);
			return buildPlanSnapshot(plan, rawTickets, db.listDeliveries(plan.planId), effectiveViewerId);
		});
		return { snapshots, boardByPlanId };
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
	if (!sanitizeSwarmText(goal)) {
		notify(ctx, "请提供有效的研究目标：/swarm <研究目标>", "warning");
		return;
	}
	const bots = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		agentDir: options.agentDir,
		events: pi.events,
	});
	const prompt = buildSwarmCoordinatorPrompt({ goal, bots, cwd: ctx.cwd });
	dispatchSwarmUserMessage(pi, ctx, prompt);
}

function handleSwarmStatus(
	ctx: ExtensionCommandContext,
	options: SwarmCommandOptions,
	planId?: string,
	allProjects?: boolean,
): void {
	if (!validateOptionalPlanId(ctx, planId)) return;
	const viewer = resolveStatusViewer(ctx);
	const { snapshots, boardByPlanId } = readPlanStatusData(
		options,
		viewer.viewerId,
		viewer.authorizedBlindViewerId,
		planId,
		allProjects ? undefined : ctx.cwd,
	);
	const report = formatSwarmStatusReport(snapshots, planId, boardByPlanId);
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
	if (!validateOptionalPlanId(ctx, planId)) return;
	dispatchSwarmUserMessage(pi, ctx, buildSwarmRecoverPrompt(planId));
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
	if (!validateOptionalPlanId(ctx, planId)) return;
	dispatchSwarmUserMessage(pi, ctx, buildSwarmHandoffPrompt(planId));
}

function handleSwarmBudget(
	ctx: ExtensionCommandContext,
	options: SwarmCommandOptions,
	parsed: Extract<ParsedSwarmCommand, { kind: "budget" }>,
): void {
	const blocked = checkSwarmWriteAccess(ctx, "budget", options.readOnly);
	if (blocked) {
		notify(ctx, blocked, "error");
		return;
	}
	if (parsed.deltaTokens === undefined) {
		notify(
			ctx,
			`无效的预算增量 "${sanitizeSwarmText(parsed.rawArg ?? "", 64, true)}"：请使用如 /swarm budget +2m、+500k 或正整数 tokens。`,
			"error",
		);
		return;
	}
	if (!validateOptionalPlanId(ctx, parsed.planId)) return;
	const sessionId = ctx.sessionManager.getSessionId();
	const res = extendRootBudget(sessionId, parsed.deltaTokens, {
		agentDir: options.agentDir,
		planId: parsed.planId,
	});
	const planNote = res.updatedPlanIds.length
		? `（已同步扩展计划上限：${res.updatedPlanIds.join(", ")}）`
		: "";
	notify(
		ctx,
		`已追加子助手根预算 +${res.deltaTokens.toLocaleString("en-US")} tokens（累计追加 +${res.totalExtensionTokens.toLocaleString("en-US")} tokens），已立即恢复派发${planNote}。`,
		"info",
	);
}

function handleSwarmHelp(ctx: ExtensionCommandContext, options: SwarmCommandOptions): void {
	const viewer = resolveStatusViewer(ctx);
	const activeCount = readPlanStatusData(
		options,
		viewer.viewerId,
		viewer.authorizedBlindViewerId,
		undefined,
		ctx.cwd,
	).snapshots.filter((snapshot) => snapshot.plan.status === "active").length;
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
				handleSwarmStatus(ctx, options, parsed.planId, parsed.allProjects);
				return;
			}
			if (parsed.kind === "budget") {
				handleSwarmBudget(ctx, options, parsed);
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
