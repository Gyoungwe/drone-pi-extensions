import { dirname, resolve } from "node:path";
import { canonicalizePathSync, isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { expandHome } from "@gyoungwe/node-runtime/pi-settings";
import { botCapabilities, isEgressToolName, isWriteToolName } from "../definition.js";
import { getPiBotsPaths, projectAgentsDir } from "../paths.js";
import type { BotDefinition, BotPermission, HandoffBrief, RunBudget } from "../types.js";
import { DEFAULT_RUN_BUDGET } from "../types.js";

const BRIEF_FIELDS: ReadonlyArray<keyof HandoffBrief> = ["goal", "scope", "acceptance", "verify", "report"];

const AGENT_SHELL_MUTATION_RE =
	/(?:>|>>|\b(?:tee|rm|mv|cp|ln|install|dd|truncate|touch|mkdir|chmod|chown|sed\s+-i|perl\s+-i|python\d?|ruby|awk|rsync|node|sh|bash|zsh|dash|ksh|pwsh|eval|set-content|out-file|add-content|new-item|remove-item|move-item|copy-item)\b)/iu;

const REVIEW_ALLOWED_TOOLS = new Set([
	"handoff_report",
	"contact_supervisor",
	"bot_report",
	"bot_reply",
	"read",
	"grep",
	"find",
	"ls",
	"bot_roster",
	"item_list",
	"item_show",
	"bot_propose",
]);

export interface ValidateBriefOptions {
	continueRunId?: string;
	playbook?: string;
	task?: string;
	reviewFiles?: string[];
}

export function resolveEffectiveBrief(
	brief: Partial<HandoffBrief> | undefined,
	options?: ValidateBriefOptions,
): HandoffBrief | undefined {
	const playbook = options?.playbook?.trim();
	const continueRunId = options?.continueRunId?.trim();
	if (!playbook) {
		if (!brief) return undefined;
		if (!continueRunId) return brief as HandoffBrief;
		const hasAnyField = BRIEF_FIELDS.some((f) => typeof brief[f] === "string" && brief[f].trim().length > 0);
		if (!hasAnyField) return undefined;
		const scope =
			options?.reviewFiles && options.reviewFiles.length > 0
				? options.reviewFiles.join(", ")
				: `follow-up on ${continueRunId}`;
		return {
			goal: brief.goal?.trim() || options?.task?.trim() || `Continue ${continueRunId}`,
			scope: brief.scope?.trim() || scope,
			acceptance: brief.acceptance?.trim() || `Complete follow-up for ${continueRunId}`,
			verify: brief.verify?.trim() || "Verify follow-up changes and prior context",
			report: brief.report?.trim() || "Summarize follow-up findings",
		};
	}
	const scope =
		options?.reviewFiles && options.reviewFiles.length > 0
			? options.reviewFiles.join(", ")
			: "current workspace";
	return {
		goal: brief?.goal?.trim() || options?.task?.trim() || `Execute playbook ${playbook}`,
		scope: brief?.scope?.trim() || scope,
		acceptance: brief?.acceptance?.trim() || `Follow playbook ${playbook}`,
		verify: brief?.verify?.trim() || "Inspect referenced files and evidence",
		report: brief?.report?.trim() || "Submit structured findings via bot_report",
	};
}

export function validateBrief(
	bot: BotDefinition,
	brief: Partial<HandoffBrief> | undefined,
	options?: ValidateBriefOptions,
): string | undefined {
	if (options?.continueRunId?.trim()) return undefined;
	if (options?.playbook?.trim()) return undefined;
	if (bot.idDerived && !brief) return undefined;
	if (!brief || typeof brief !== "object") {
		return `Bot "${bot.id}" has an explicit id and requires a complete brief (goal, scope, acceptance, verify, report).`;
	}
	const missing = BRIEF_FIELDS.filter((field) => {
		const val = brief[field];
		return typeof val !== "string" || val.trim().length === 0;
	});
	if (missing.length > 0) {
		return `Brief for bot "${bot.id}" is missing required non-empty fields: ${missing.join(", ")}.`;
	}
	return undefined;
}

export function effectivePermission(
	bot: BotDefinition,
	depth: number,
	parentHasUser: boolean,
): BotPermission {
	if (bot.permission === "full" && depth === 1 && parentHasUser) return "full";
	return "ask";
}

export interface DispatchGuardInput {
	callerBotId: string;
	callerBot?: BotDefinition;
	targetBot: BotDefinition;
	callChain: string[];
	depth: number;
	totalRuns: number;
	activeInParent: number;
	pairRoundCount: number;
	totalTokens: number;
	requiredTools?: string[];
	budget?: RunBudget;
}

export function checkDispatchGuards(input: DispatchGuardInput): string | undefined {
	const budget = input.budget ?? DEFAULT_RUN_BUDGET;
	if (!input.targetBot.enabled) {
		return `Bot "${input.targetBot.id}" is disabled.`;
	}
	const caps = botCapabilities(input.callerBotId, input.callerBot);
	if (!caps.exec || !caps.egress) {
		return 'Review bot ("review") is not allowed to call other bots.';
	}
	if (input.callerBot && input.callerBot.calls !== "*") {
		if (!input.callerBot.calls.includes(input.targetBot.id)) {
			return `Bot "${input.callerBot.id}" is not permitted to call "${input.targetBot.id}".`;
		}
	}
	if (input.depth >= budget.maxDepth) {
		return `Subagent dispatch depth limit reached (depth ${input.depth} >= max ${budget.maxDepth}).`;
	}
	if (input.callChain.includes(input.targetBot.id)) {
		return `Cycle detected in call chain: "${input.targetBot.id}" is already active in [${input.callChain.join(" -> ")}].`;
	}
	if (input.pairRoundCount >= budget.maxPairRounds) {
		return `Rework round limit reached for ${input.callerBotId} -> ${input.targetBot.id} (max ${budget.maxPairRounds}).`;
	}
	if (input.totalRuns >= budget.maxTotalRuns) {
		return `Root run limit reached (${input.totalRuns} >= max ${budget.maxTotalRuns}).`;
	}
	if (input.activeInParent >= budget.maxParallelPerParent) {
		return `Parallel child limit reached for parent session (max ${budget.maxParallelPerParent}).`;
	}
	if (budget.maxTokens > 0 && input.totalTokens >= budget.maxTokens) {
		return `Token budget exceeded for root run (${input.totalTokens} >= max ${budget.maxTokens}). Run /swarm budget +2m or call extendRootBudget() to add +2,000,000 tokens and resume.`;
	}
	return checkRequiredTools(input.targetBot, input.requiredTools);
}

function checkRequiredTools(targetBot: BotDefinition, requiredTools?: string[]): string | undefined {
	if (!requiredTools || requiredTools.length === 0) return undefined;
	if (targetBot.tools.includes("*")) return undefined;
	const allowed = new Set(targetBot.tools.map((name) => name.toLowerCase()));
	const missing = requiredTools.filter((name) => !allowed.has(name.toLowerCase()));
	if (missing.length > 0) {
		return `Bot "${targetBot.id}" lacks required tools: ${missing.join(", ")}.`;
	}
	return undefined;
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
	return isPathWithin(canonicalizePathSync(targetPath), canonicalizePathSync(rootDir));
}

function extractTargetPath(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const rec = input as Record<string, unknown>;
	for (const key of ["path", "file_path", "filePath", "target_path", "targetPath"]) {
		if (typeof rec[key] === "string" && rec[key].trim().length > 0) return rec[key].trim();
	}
	return undefined;
}

function extractCommand(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const rec = input as Record<string, unknown>;
	if (typeof rec.command === "string") return rec.command;
	if (typeof rec.cmd === "string") return rec.cmd;
	return undefined;
}

function deobfuscateShellPath(cmd: string): string {
	return cmd
		.replaceAll("\\", "/")
		.replaceAll(/''|""/gu, "")
		.replaceAll(/(['"])([a-zA-Z0-9._-]+)\1/gu, "$2");
}

function commandTouchesAgentsDir(cmd: string, cwd: string, userDir: string, projDir: string): boolean {
	const rawNorm = cmd.replaceAll("\\", "/");
	const norm = deobfuscateShellPath(cmd);
	const normUser = userDir.replaceAll("\\", "/");
	const normProj = projDir.replaceAll("\\", "/");
	const normUserParent = dirname(userDir).replaceAll("\\", "/");
	if (norm.includes(normUser) || norm.includes(normProj) || rawNorm.includes(normUser)) return true;
	if (/\.pi(?:\/agent)?\/agents(?:\/|\b)/iu.test(norm)) return true;
	const mentionsAgentsWord = /\bagents(?:\/|\b)/iu.test(norm);
	if (
		mentionsAgentsWord &&
		(/(?:(?:^|[\s/'"`~])\.pi(?:\/|$|[\s;&|])|PI_CODING_AGENT_DIR)/iu.test(norm) ||
			(normUserParent.length > 1 && norm.includes(normUserParent)))
	) {
		return true;
	}
	for (const rawToken of norm.split(/[\s;&|<>()]+/u)) {
		const token = rawToken.replaceAll(/^['"]+|['"]+$/gu, "");
		if (!token || token.startsWith("-")) continue;
		const resolved = resolve(cwd, expandHome(token));
		if (
			isInsideDir(resolved, userDir) ||
			isInsideDir(resolved, projDir) ||
			/\.pi(?:\/agent)?\/agents(?:\/|$)/iu.test(resolved.replaceAll("\\", "/"))
		) {
			return true;
		}
	}
	return false;
}

/**
 * Enforce "only users can create/edit bots": block model writes, edits, or mutating shell commands
 * targeting `<agentDir>/agents` or `<cwd>/.pi/agents`.
 */
export function isAgentDirWriteBlocked(
	toolName: string,
	input: unknown,
	cwd: string,
	agentDir?: string,
): string | undefined {
	const userDir = getPiBotsPaths(agentDir).userAgentsDir;
	const projDir = projectAgentsDir(cwd);
	const lowerTool = toolName.trim().toLowerCase();

	if (lowerTool === "write" || lowerTool === "edit" || lowerTool === "notebook_edit") {
		const rawPath = extractTargetPath(input);
		if (!rawPath) return undefined;
		const resolved = resolve(cwd, expandHome(rawPath));
		if (isInsideDir(resolved, userDir) || isInsideDir(resolved, projDir)) {
			return "Blocked: models cannot create or modify bot definitions under agents/. Only the user may manage bot definitions.";
		}
		return undefined;
	}

	if (lowerTool === "bash" || lowerTool === "powershell") {
		const cmd = extractCommand(input);
		if (!cmd) return undefined;
		if (commandTouchesAgentsDir(cmd, cwd, userDir, projDir) && AGENT_SHELL_MUTATION_RE.test(cmd)) {
			return "Blocked: shell commands cannot modify bot definitions under agents/. Only the user may manage bot definitions.";
		}
	}
	return undefined;
}

export interface ReviewToolDescriptor {
	name: string;
	annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
}

export function isReviewWriteBlocked(
	toolName: string,
	registeredTools?: readonly ReviewToolDescriptor[],
	caps = { exec: false, egress: false },
): string | undefined {
	const lower = toolName.trim().toLowerCase();
	if (caps.exec && caps.egress) return undefined;
	if (REVIEW_ALLOWED_TOOLS.has(lower)) return undefined;
	if (lower === "subagent") {
		return 'Blocked: review bot cannot invoke "subagent".';
	}
	if (!caps.exec && isWriteToolName(lower)) {
		return `Blocked: review bot cannot invoke write/exec tool "${toolName}".`;
	}
	const descriptor = registeredTools?.find((t) => t.name.toLowerCase() === lower);
	if (!caps.egress && (isEgressToolName(lower) || descriptor?.annotations?.openWorldHint === true)) {
		return `Blocked: read-only bot without egress cannot invoke network tool "${toolName}".`;
	}
	if (!caps.exec && descriptor && descriptor.annotations?.readOnlyHint !== true) {
		return `Blocked: review bot cannot invoke non-read-only tool "${toolName}".`;
	}
	return undefined;
}
