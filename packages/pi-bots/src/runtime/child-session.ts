import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS, type EventBusLike, requestSingle } from "../events.js";
import type { BotDefinition, HandoffBrief, RunContext } from "../types.js";
import {
	buildChildSettingsInit,
	filterChildExtensions,
	needsWritableChildExtensions,
} from "./child-extensions.js";
import { deleteChildRuntimeContext, getRuntimeState, rekeyChildRuntimeContext } from "./state.js";

const LOCAL_MAX_SLOTS = 6;

export interface ChildUsageRecord {
	provider: string;
	model: string;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	};
}

export interface ChildSessionHandle {
	sessionId: string;
	prompt: (text: string) => Promise<void>;
	subscribe?: (listener: (event: unknown) => void) => () => void;
	abort?: () => Promise<void>;
	dispose?: () => void | Promise<void>;
	getLastAssistantText?: () => string | undefined;
	getLastStopReason?: () => string | undefined;
	getLastErrorMessage?: () => string | undefined;
	getTokenUsage?: () => number;
	getUsageRecord?: () => ChildUsageRecord | undefined;
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizeUsageRecord(record: ChildUsageRecord | undefined): ChildUsageRecord | undefined {
	if (!record || typeof record !== "object") return undefined;
	const provider = typeof record.provider === "string" ? record.provider.trim() : "";
	const model = typeof record.model === "string" ? record.model.trim() : "";
	const usage = record.usage;
	const cost = usage?.cost;
	if (!provider || !model || !usage || !cost) return undefined;
	if (
		!isFiniteNonNegative(usage.input) ||
		!isFiniteNonNegative(usage.output) ||
		!isFiniteNonNegative(usage.cacheRead) ||
		!isFiniteNonNegative(usage.cacheWrite) ||
		!isFiniteNonNegative(usage.totalTokens) ||
		!isFiniteNonNegative(cost.input) ||
		!isFiniteNonNegative(cost.output) ||
		!isFiniteNonNegative(cost.cacheRead) ||
		!isFiniteNonNegative(cost.cacheWrite) ||
		!isFiniteNonNegative(cost.total)
	) {
		return undefined;
	}
	if (usage.totalTokens <= 0 && cost.total <= 0) return undefined;
	return {
		provider,
		model,
		usage: {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			totalTokens: usage.totalTokens,
			cost: {
				input: cost.input,
				output: cost.output,
				cacheRead: cost.cacheRead,
				cacheWrite: cost.cacheWrite,
				total: cost.total,
			},
		},
	};
}

export function forwardChildUsageToParent(
	pi: ExtensionAPI,
	childHandle: ChildSessionHandle,
	targetBotId: string,
): void {
	const appendUsage = (pi as { appendUsage?: (entry: Record<string, unknown>) => void }).appendUsage;
	if (typeof appendUsage !== "function") return;
	try {
		const record = sanitizeUsageRecord(childHandle.getUsageRecord?.());
		if (!record) return;
		const note = typeof targetBotId === "string" ? targetBotId.trim() : "";
		appendUsage.call(pi, {
			kind: "subagent",
			provider: record.provider,
			model: record.model,
			usage: record.usage,
			...(note ? { note } : {}),
		});
	} catch {
		// Best-effort forwarding for Pi 1.8.0+; never interrupt child outcome finalization.
	}
}

export function buildChildPrompt(input: {
	bot: BotDefinition;
	task: string;
	brief?: HandoffBrief;
	playbook?: string;
	reviewFiles?: string[];
	previousSummary?: string;
	source?: "interactive" | "channel" | "schedule";
}): string {
	const sections: string[] = [];
	if (input.source === "channel") sections.push("来源：频道");
	if (input.source === "schedule") sections.push("来源：例行任务");
	if (input.previousSummary) {
		sections.push(`Previous run summary (follow-up):\n${input.previousSummary}`);
	}
	if (input.brief) {
		sections.push(
			[
				"Task Brief:",
				`- Goal: ${input.brief.goal}`,
				`- Scope: ${input.brief.scope}`,
				`- Acceptance: ${input.brief.acceptance}`,
				`- Verify: ${input.brief.verify}`,
				`- Report: ${input.brief.report}`,
			].join("\n"),
		);
	}
	if (input.playbook) sections.push(`Playbook: ${input.playbook}`);
	if (input.reviewFiles && input.reviewFiles.length > 0) {
		sections.push(`Files to review:\n${input.reviewFiles.map((f) => `- ${f}`).join("\n")}`);
	}
	sections.push(`Task:\n${input.task}`);
	return sections.join("\n\n");
}

function proxyChildUi(parentUi?: ExtensionUIContext): Partial<ExtensionUIContext> | undefined {
	if (!parentUi) return undefined;
	return {
		confirm: (title, message) => parentUi.confirm(title, message),
		select: (title, options) => parentUi.select(title, options),
		input: (title, placeholder) => parentUi.input(title, placeholder),
		notify: (message, level) => parentUi.notify(message, level),
	};
}

export async function acquireSlot(
	events: EventBusLike,
	runId: string,
	background: boolean,
): Promise<{ granted: boolean; release: () => Promise<void>; reason?: string }> {
	const reply = await requestSingle<{ granted?: boolean; leaseId?: string; reason?: string }>(
		events,
		BOT_EVENTS.slot,
		{ action: "acquire", runId, background },
	);
	if (reply.claimed) {
		if (reply.value?.granted !== true) {
			return {
				granted: false,
				reason: reply.value?.reason ?? "No global subagent slot available.",
				release: async () => undefined,
			};
		}
		const leaseId = reply.value.leaseId;
		return {
			granted: true,
			release: async () => {
				await requestSingle(events, BOT_EVENTS.slot, { action: "release", runId, leaseId });
			},
		};
	}

	const slots = getRuntimeState().localSlots;
	const limit = background ? Math.max(1, LOCAL_MAX_SLOTS - 1) : LOCAL_MAX_SLOTS;
	if (slots.size >= limit) {
		return {
			granted: false,
			reason: `Local subagent concurrency limit reached (${slots.size}/${limit}).`,
			release: async () => undefined,
		};
	}
	slots.add(runId);
	return {
		granted: true,
		release: async () => {
			slots.delete(runId);
		},
	};
}

function trackAssistantMessages(session: { subscribe: (listener: (event: unknown) => void) => () => void }) {
	let lastText = "";
	let lastStopReason: string | undefined;
	let lastErrorMessage: string | undefined;
	const unsub = session.subscribe((event) => {
		const rec = event as {
			type?: string;
			message?: { role?: string; content?: unknown; stopReason?: unknown; errorMessage?: unknown };
		};
		if (rec.type === "message_end" && rec.message?.role === "assistant") {
			lastStopReason = typeof rec.message.stopReason === "string" ? rec.message.stopReason : undefined;
			lastErrorMessage = typeof rec.message.errorMessage === "string" ? rec.message.errorMessage : undefined;
			if (Array.isArray(rec.message.content)) {
				const text = rec.message.content
					.filter(
						(part): part is { type: "text"; text: string } =>
							part?.type === "text" && typeof part.text === "string",
					)
					.map((part) => part.text)
					.join("\n");
				if (text) lastText = text;
			}
		}
	});
	return {
		unsub,
		getLastAssistantText: () => lastText,
		getLastStopReason: () => lastStopReason,
		getLastErrorMessage: () => lastErrorMessage,
	};
}

function buildNativeUsageRecord(session: {
	model?: { provider: string; id: string };
	getSessionStats: () => {
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
		cost: number;
	};
}): ChildUsageRecord | undefined {
	const model = session.model;
	if (!model) return undefined;
	const stats = session.getSessionStats();
	return sanitizeUsageRecord({
		provider: model.provider,
		model: model.id,
		usage: {
			input: stats.tokens.input,
			output: stats.tokens.output,
			cacheRead: stats.tokens.cacheRead,
			cacheWrite: stats.tokens.cacheWrite,
			totalTokens: stats.tokens.total,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: stats.cost },
		},
	});
}

export async function cleanupChildDispatch(
	childHandle: ChildSessionHandle | undefined,
	runCtx: RunContext,
	actualSessionId: string,
	counters: { activeByParent: Map<string, number> },
	releaseSlot: () => Promise<void>,
): Promise<void> {
	const state = getRuntimeState();
	try {
		await childHandle?.dispose?.();
	} finally {
		deleteChildRuntimeContext(runCtx.sessionId);
		deleteChildRuntimeContext(actualSessionId);
		const remaining = Math.max(0, (state.activeByParent.get(runCtx.parentSessionId) ?? 1) - 1);
		state.activeByParent.set(runCtx.parentSessionId, remaining);
		counters.activeByParent.set(runCtx.parentSessionId, remaining);
		await releaseSlot();
	}
}

export async function disposeChildSession(
	session: {
		extensionRunner?: {
			emit: (event: { type: "session_shutdown"; reason: "quit" }) => Promise<unknown>;
		};
		dispose: () => void;
	},
	unsub?: () => void,
): Promise<void> {
	unsub?.();
	try {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		session.dispose();
	}
}

export async function bindNativeChildExtensions(
	session: {
		sessionId: string;
		bindExtensions: (o: { uiContext?: ExtensionUIContext }) => Promise<void>;
		dispose?: () => void;
	},
	runCtx: RunContext,
	parentUi?: ExtensionUIContext,
): Promise<void> {
	rekeyChildRuntimeContext(runCtx.sessionId, session.sessionId, runCtx);
	const uiProxy = proxyChildUi(parentUi);
	try {
		await session.bindExtensions(uiProxy ? { uiContext: uiProxy as ExtensionUIContext } : {});
	} catch (error) {
		deleteChildRuntimeContext(session.sessionId);
		session.dispose?.();
		throw error;
	}
}

async function createNativeChildSession(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	runCtx: RunContext;
	agentDir: string;
}): Promise<ChildSessionHandle> {
	const { pi, ctx, runCtx, agentDir } = options;
	const writable = needsWritableChildExtensions(runCtx.bot);
	const parentSettings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
	const childSettingsInit = buildChildSettingsInit(runCtx.bot, parentSettings);
	const hasPackages = (childSettingsInit.packages?.length ?? 0) > 0;
	const childSettings = SettingsManager.inMemory(childSettingsInit);
	const loader = new DefaultResourceLoader({
		cwd: runCtx.cwd,
		agentDir,
		settingsManager: childSettings,
		eventBus: pi.events,
		noExtensions: !hasPackages,
		noSkills: runCtx.bot.skills.length === 0,
		noPromptTemplates: true,
		extensionsOverride: (base) => ({
			...base,
			extensions: filterChildExtensions(base.extensions, writable),
		}),
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: runCtx.cwd,
		agentDir,
		tools: runCtx.bot.tools,
		resourceLoader: loader,
		settingsManager: childSettings,
		sessionManager: SessionManager.inMemory(),
	});
	await bindNativeChildExtensions(session, runCtx, ctx.hasUI ? ctx.ui : undefined);
	const tracker = trackAssistantMessages(session);
	return {
		sessionId: session.sessionId,
		prompt: (text) => session.prompt(text),
		subscribe: (listener) => session.subscribe(listener),
		abort: () => session.abort(),
		dispose: () => disposeChildSession(session, tracker.unsub),
		getLastAssistantText: tracker.getLastAssistantText,
		getLastStopReason: tracker.getLastStopReason,
		getLastErrorMessage: tracker.getLastErrorMessage,
		getTokenUsage: () => session.getSessionStats().tokens.total,
		getUsageRecord: () => buildNativeUsageRecord(session),
	};
}

export async function spawnChildSession(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	runCtx: RunContext;
	promptSegments: string[];
	continueRunId?: string;
	agentDir: string;
}): Promise<ChildSessionHandle> {
	const { pi, ctx, runCtx, promptSegments, continueRunId, agentDir } = options;
	const hostSpawn = await requestSingle<{ session?: ChildSessionHandle }>(
		pi.events,
		BOT_EVENTS.sessionSpawn,
		{
			botId: runCtx.botId,
			cwd: runCtx.cwd,
			tools: runCtx.bot.tools,
			extensions: runCtx.bot.extensions,
			mcpServers: runCtx.bot.mcpServers,
			skills: runCtx.bot.skills,
			model: runCtx.bot.model,
			promptSegments,
			parentSessionId: runCtx.parentSessionId,
			runContext: runCtx,
			permission: runCtx.effectivePermission,
			...(continueRunId ? { continueRunId } : {}),
		},
	);
	if (hostSpawn.claimed && hostSpawn.value?.session) {
		return hostSpawn.value.session;
	}
	return createNativeChildSession({ pi, ctx, runCtx, agentDir });
}
