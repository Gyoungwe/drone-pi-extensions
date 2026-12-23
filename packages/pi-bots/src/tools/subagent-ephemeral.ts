import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { botCapabilities, sha256Text } from "../definition.js";
import { discoverBots, findBotInRoster } from "../discovery.js";
import type { DispatchChildOutcome } from "../runtime/child-runner.js";
import { caller } from "../runtime/dispatch-access.js";
import { getRuntimeState } from "../runtime/state.js";
import {
	assertValidSwarmMemberId,
	isStaticBotConflictError,
	MAX_MEMBER_BRIEF_CHARS,
	MAX_MEMBER_DISPLAY_NAME_CHARS,
	MAX_MEMBER_ROLE_SUMMARY_CHARS,
	type ResearchSwarmMemberCapabilities,
	STATIC_BOT_CONFLICT_CODE,
	sanitizeSwarmField,
} from "../swarm/swarm-board-schema.js";

export { isStaticBotConflictError, STATIC_BOT_CONFLICT_CODE };

import { type AutoBindResolver, formatCompositeMemberId } from "../swarm/auto-bind.js";
import { mergeSessionTaint } from "../swarm/member-ticket-settle.js";
import type { SessionTaintInput } from "../swarm/scheduler-ops.js";
import { resolveResearchPlanCallerAccess } from "../swarm/tool-auth.js";
import type { BotDefinition } from "../types.js";
import type { Provenance } from "../types-envelope.js";

export interface EphemeralRoleInput {
	id: string;
	name: string;
	roleSummary?: string;
	brief: string;
	capabilities?: { exec?: boolean; egress?: boolean };
	model?: string;
	planId?: string;
	ticketId?: string;
}

export const EPHEMERAL_ROLE_SCHEMA = {
	type: "object",
	required: ["id", "name", "brief"],
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		roleSummary: { type: "string" },
		brief: { type: "string" },
		capabilities: {
			type: "object",
			properties: { exec: { type: "boolean" }, egress: { type: "boolean" } },
			additionalProperties: false,
		},
		model: { type: "string" },
		planId: { type: "string" },
		ticketId: { type: "string" },
	},
	additionalProperties: false,
} as const;
export interface BuiltEphemeralBot {
	readonly bot: BotDefinition;
	readonly memberId?: string;
	readonly roleSummary: string;
	readonly brief: string;
	readonly capabilities: ResearchSwarmMemberCapabilities;
	readonly planId?: string;
	readonly ticketId?: string;
	readonly ephemeral?: boolean;
	readonly presetBotId?: string;
	readonly sessionTaint?: SessionTaintInput;
	readonly parentTainted?: boolean;
}

export function isChildCallerSession(ctx: ExtensionContext): boolean {
	const sid = ctx.sessionManager.getSessionId();
	return Boolean(caller(sid).run || getRuntimeState().sessionIdentities.get(sid)?.isChild);
}

export function buildStaticMemberSyncDescriptor(
	bot: BotDefinition,
	planId: string,
	ticketId?: string,
	guard?: { ctx: ExtensionContext; provenance?: Provenance; useCompositeMemberId?: boolean },
): BuiltEphemeralBot {
	let sessionTaint: SessionTaintInput | undefined;
	if (guard) {
		const sessionId = guard.ctx.sessionManager.getSessionId();
		const callerInfo = caller(sessionId);
		const identity = getRuntimeState().sessionIdentities.get(sessionId);
		const access = resolveResearchPlanCallerAccess(guard.ctx);
		if (callerInfo.run || identity?.isChild || access.isChild)
			throw new Error(
				`Blocked: child/subagent session "${callerInfo.id}" cannot bind static bot "${bot.id}" to plan "${planId}".`,
			);
		if (access.isReadOnly)
			throw new Error(
				`Blocked: read-only session "${callerInfo.id}" cannot bind static bot "${bot.id}" to plan "${planId}".`,
			);
		sessionTaint = mergeSessionTaint(
			access.isTainted ? { tainted: true, taintSources: access.taintSources } : undefined,
			identity,
			guard.provenance,
		);
	}
	assertValidSwarmMemberId(bot.id);
	const memberId = guard?.useCompositeMemberId ? formatCompositeMemberId(bot.id, ticketId) : undefined;
	const roleSummary = sanitizeSwarmField(
		bot.description || bot.name || bot.id,
		MAX_MEMBER_ROLE_SUMMARY_CHARS,
		true,
	);
	const brief = sanitizeSwarmField(bot.description || `Static bot @${bot.id}`, MAX_MEMBER_BRIEF_CHARS, false);
	const caps = botCapabilities(bot.id, bot);
	return {
		bot,
		...(memberId ? { memberId } : {}),
		roleSummary,
		brief,
		capabilities: { exec: caps.exec, egress: caps.egress },
		planId,
		...(ticketId ? { ticketId } : {}),
		ephemeral: false,
		presetBotId: bot.id,
		...(sessionTaint ? { sessionTaint, parentTainted: true } : {}),
	};
}

const EPHEMERAL_BASE_TOOLS = ["read", "grep", "find", "ls", "research_plan", "bot_report"] as const;
const EPHEMERAL_EXEC_TOOLS = ["edit", "write", "bash"] as const;
const EPHEMERAL_EGRESS_TOOLS = ["web_search", "fetch_content"] as const;

function buildMinimalTools(capabilities: ResearchSwarmMemberCapabilities): string[] {
	const tools: string[] = [...EPHEMERAL_BASE_TOOLS];
	if (capabilities.exec) tools.push(...EPHEMERAL_EXEC_TOOLS);
	if (capabilities.egress) tools.push(...EPHEMERAL_EGRESS_TOOLS);
	return tools;
}

function parseEphemeralRoleFields(raw: EphemeralRoleInput) {
	const trimOpt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	const id = assertValidSwarmMemberId(typeof raw.id === "string" ? raw.id : "");
	const name = sanitizeSwarmField(trimOpt(raw.name) ?? "", MAX_MEMBER_DISPLAY_NAME_CHARS, true);
	if (!name) throw new Error('ephemeralRole requires a non-empty "name".');
	const brief = sanitizeSwarmField(trimOpt(raw.brief) ?? "", MAX_MEMBER_BRIEF_CHARS, false);
	if (!brief) throw new Error('ephemeralRole requires a non-empty "brief".');
	const roleSummary = sanitizeSwarmField(
		trimOpt(raw.roleSummary) ?? name,
		MAX_MEMBER_ROLE_SUMMARY_CHARS,
		true,
	);
	const rawModel = trimOpt(raw.model);
	const model = rawModel ? sanitizeSwarmField(rawModel, 128, true) : undefined;
	return {
		id,
		name,
		brief,
		roleSummary,
		model,
		planId: trimOpt(raw.planId),
		ticketId: trimOpt(raw.ticketId),
	};
}

const EPHEMERAL_CONFLICTING_FIELDS = [
	"bot",
	"agent",
	"continue",
	"sessionId",
	"resumeSessionFile",
	"runId",
	"dispatchId",
	"attemptId",
] as const;
type EphemeralConflictFields = Partial<Record<(typeof EPHEMERAL_CONFLICTING_FIELDS)[number], unknown>>;
export function assertEphemeralItemShape(item: EphemeralConflictFields): void {
	const conflict = EPHEMERAL_CONFLICTING_FIELDS.find((key) => {
		const value = item[key];
		return value !== undefined && !(typeof value === "string" && value.trim().length === 0);
	});
	if (conflict) throw new Error(`ephemeralRole is one-shot and cannot be combined with "${conflict}".`);
}

export function buildEphemeralBotDefinition(options: {
	ephemeralRole: EphemeralRoleInput;
	ctx: ExtensionContext;
	provenance?: Provenance;
}): BuiltEphemeralBot {
	const sessionId = options.ctx.sessionManager.getSessionId();
	const callerInfo = caller(sessionId);
	const identity = getRuntimeState().sessionIdentities.get(sessionId);
	const access = resolveResearchPlanCallerAccess(options.ctx);
	if (callerInfo.run || identity?.isChild || access.isChild) {
		throw new Error(
			`Blocked: child/subagent session "${callerInfo.id}" cannot spawn an ephemeralRole worker.`,
		);
	}
	// Chain steps inherit taint from earlier handoffs; that provenance never reaches runContexts.
	if (
		access.isTainted ||
		options.provenance?.tainted ||
		(options.provenance?.taintSources?.length ?? 0) > 0
	) {
		throw new Error(`Blocked: tainted session "${callerInfo.id}" cannot spawn an ephemeralRole worker.`);
	}
	const { id, name, brief, roleSummary, model, planId, ticketId } = parseEphemeralRoleFields(
		options.ephemeralRole,
	);
	const capabilities: ResearchSwarmMemberCapabilities = {
		exec: Boolean(options.ephemeralRole.capabilities?.exec === true && callerInfo.exec),
		egress: Boolean(options.ephemeralRole.capabilities?.egress === true && callerInfo.egress),
	};
	const tools = buildMinimalTools(capabilities);
	const prompt = [
		`You are @${id} (${name}), an ephemeral task-specific research worker.`,
		`Role summary: ${roleSummary}`,
		"",
		"Task-scoped brief & non-overlapping ownership rules:",
		brief,
	].join("\n");
	const bot: BotDefinition = {
		id,
		idDerived: true,
		name,
		description: roleSummary,
		tools,
		...(model ? { model } : {}),
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		capabilities,
		schedule: [],
		enabled: true,
		prompt,
		sourceKind: "ephemeral",
		sourcePath: `ephemeral://${id}`,
		sha256: sha256Text(JSON.stringify({ id, name, roleSummary, brief, capabilities, tools, model })),
		bundled: false,
		bundledVerified: false,
	};
	return { bot, roleSummary, brief, capabilities, planId, ticketId };
}

export async function buildEphemeralForDispatch(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	item: EphemeralConflictFields & { ephemeralRole: EphemeralRoleInput };
	provenance?: Provenance;
}): Promise<BuiltEphemeralBot> {
	assertEphemeralItemShape(options.item);
	const built = buildEphemeralBotDefinition({
		ephemeralRole: options.item.ephemeralRole,
		ctx: options.ctx,
		provenance: options.provenance,
	});
	const roster = await discoverBots({
		cwd: options.ctx.cwd,
		projectTrusted: options.ctx.isProjectTrusted(),
		events: options.pi.events,
	});
	const shadowed = findBotInRoster(roster, built.bot.id) ?? findBotInRoster(roster, built.bot.name);
	if (shadowed) {
		throw new Error(
			`ephemeralRole "${built.bot.id}" would shadow static bot "${shadowed.id}"; pick a distinct id/name.`,
		);
	}
	return built;
}
export type EphemeralOutcomeLike =
	| Pick<
			DispatchChildOutcome,
			"status" | "state" | "sessionId" | "text" | "tainted" | "taintSources" | "handoffId"
	  >
	| {
			status: "failed";
			text: string;
			sessionId?: string;
			state?: string;
			tainted?: boolean;
			taintSources?: string[];
			handoffId?: string;
	  };
export interface EphemeralMemberSync {
	resolveAutoBind?: AutoBindResolver;
	onStart(built: BuiltEphemeralBot, dispatchToken?: string): void;
	onSessionBound?(built: BuiltEphemeralBot, sessionId: string, dispatchToken?: string): void;
	onFinish(built: BuiltEphemeralBot, outcome: EphemeralOutcomeLike, dispatchToken?: string): void;
}

/** Ledger sync must not abort the child run; failed finishes replay on the next research_plan call. */
export function trySyncEphemeralMember(run: () => void, rethrowStaticConflict = false): string | undefined {
	try {
		run();
		return undefined;
	} catch (error) {
		if (rethrowStaticConflict && isStaticBotConflictError(error)) throw error;
		return errorMessage(error);
	}
}

export const trySyncMemberStart = (run: () => void): string | undefined => trySyncEphemeralMember(run, true);

export function withMemberSyncError(
	outcome: DispatchChildOutcome,
	...errors: (string | undefined)[]
): DispatchChildOutcome {
	const memberSyncError = errors.filter(Boolean).join("; ");
	if (!memberSyncError) return outcome;
	return {
		...outcome,
		text: `${outcome.text}\n\nSwarm ledger member sync failed (retried on the next research_plan call): ${memberSyncError}`,
		details: { ...outcome.details, memberSyncError },
	};
}

export function resolveStaticMemberSyncTarget(
	item: { planId?: string; ticketId?: string; useCompositeMemberId?: boolean },
	targetBot: BotDefinition,
	ctx: ExtensionContext,
	provenance?: Provenance,
	resolveAutoBind?: AutoBindResolver,
): BuiltEphemeralBot | undefined {
	const [rawPlanId, rawTicketId] = [item.planId?.trim() || undefined, item.ticketId?.trim() || undefined];
	if (rawTicketId && !rawPlanId) {
		throw new Error('subagent "ticketId" requires "planId" to bind ledger settlement.');
	}
	const isChild = isChildCallerSession(ctx);
	const bound =
		rawPlanId && rawTicketId
			? { planId: rawPlanId, ticketId: rawTicketId }
			: (resolveAutoBind?.({
					planId: rawPlanId,
					ticketId: rawTicketId,
					botId: targetBot.id,
					cwd: ctx.cwd,
					isChild,
				}) ?? (rawPlanId ? { planId: rawPlanId } : undefined));
	return bound?.planId
		? buildStaticMemberSyncDescriptor(targetBot, bound.planId, bound.ticketId, {
				ctx,
				provenance,
				useCompositeMemberId: item.useCompositeMemberId,
			})
		: undefined;
}

export const SUBAGENT_PARAMETERS = {
	type: "object",
	properties: {
		bot: { type: "string", description: "Target bot id/name (omit when following up a live sessionId)." },
		agent: { type: "string" },
		task: { type: "string", description: "Task or follow-up message." },
		brief: {
			type: "object",
			required: ["goal", "scope", "acceptance", "verify", "report"],
			properties: {
				goal: { type: "string" },
				scope: { type: "string" },
				acceptance: { type: "string" },
				verify: { type: "string" },
				report: { type: "string" },
			},
			additionalProperties: false,
		},
		playbook: { type: "string" },
		review_files: { type: "array", items: { type: "string" } },
		mode: { type: "string", enum: ["single", "parallel", "chain"] },
		waitMode: { type: "string", enum: ["async", "bounded", "sync"] },
		waitMs: { type: "integer", minimum: 0, maximum: 300_000 },
		tasks: { type: "array", items: { type: "object" } },
		continue: { type: "string" },
		sessionId: { type: "string", description: "Live or persisted child sessionId to continue." },
		runId: { type: "string" },
		dispatchId: { type: "string" },
		attemptId: { type: "string" },
		resumeSessionFile: { type: "string" },
		cwd: { type: "string" },
		planId: { type: "string", description: "Optional research_plan planId for static bot binding." },
		ticketId: { type: "string", description: "Optional research_plan ticketId (requires planId)." },
		required_tools: { type: "array", items: { type: "string" } },
		budget: {
			type: "object",
			properties: {
				maxDepth: { type: "integer", minimum: 1 },
				maxTotalRuns: { type: "integer", minimum: 1 },
				maxParallelPerParent: { type: "integer", minimum: 1 },
				maxPairRounds: { type: "integer", minimum: 1 },
				maxTokens: { type: "integer", minimum: 0 },
			},
			additionalProperties: false,
		},
		ephemeralRole: EPHEMERAL_ROLE_SCHEMA,
	},
	additionalProperties: false,
};
