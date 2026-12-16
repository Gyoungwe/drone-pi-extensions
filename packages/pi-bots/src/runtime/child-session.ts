import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS, type ChildSessionSpawnResult, type EventBusLike, requestSingle } from "../events.js";
import type { BotDefinition, HandoffBrief, RunContext, SubagentUpdateDetails } from "../types.js";
import { sanitizeActivityText } from "./child-activity.js";
import {
	buildChildSettingsInit,
	filterChildExtensions,
	needsWritableChildExtensions,
} from "./child-extensions.js";
import { validateResumePath } from "./child-session-path.js";
import { buildNativeUsageRecord, type ChildUsageRecord, forwardChildUsageToParent } from "./child-usage.js";
import { nativeModel } from "./dispatch-access.js";
import { deleteChildRuntimeContext, getRuntimeState, rekeyChildRuntimeContext } from "./state.js";

export { type ChildUsageRecord, forwardChildUsageToParent };

const LOCAL_MAX_SLOTS = 6;

export interface ChildSessionHandle {
	sessionId: string;
	sessionFile?: string;
	resumeSessionFile?: string;
	prompt: (text: string) => Promise<void>;
	steer?: (text: string) => Promise<void>;
	followUp?: (text: string) => Promise<void>;
	subscribe?: (listener: (event: unknown) => void) => () => void;
	abort?: () => Promise<void>;
	dispose?: () => void | Promise<void>;
	getLastAssistantText?: () => string | undefined;
	getLastStopReason?: () => string | undefined;
	getLastErrorMessage?: () => string | undefined;
	getTokenUsage?: () => number;
	getUsageRecord?: () => ChildUsageRecord | undefined;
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
	sections.push(
		"Completion protocol: call bot_report with outcome=succeeded|failed|blocked and a structured summary (include blockingReason and openQuestions when outcome=blocked). Do not end without calling bot_report.",
	);
	sections.push(`Task:\n${input.task}`);
	return sections.join("\n\n");
}

export function buildChildDispatchDetails(
	baseDetails: SubagentUpdateDetails,
	input: {
		task: string;
		displayTask?: string;
		brief?: SubagentUpdateDetails["brief"];
		reviewFiles?: string[];
	},
): SubagentUpdateDetails {
	const brief = input.brief
		? {
				goal: sanitizeActivityText(input.brief.goal, 400),
				scope: sanitizeActivityText(input.brief.scope, 400),
				acceptance: sanitizeActivityText(input.brief.acceptance, 400),
				verify: sanitizeActivityText(input.brief.verify, 400),
				report: sanitizeActivityText(input.brief.report, 400),
			}
		: undefined;
	const reviewFiles = input.reviewFiles?.slice(0, 12).map((path) => sanitizeActivityText(path, 240));
	return {
		...baseDetails,
		stepCount: 0,
		currentAction: "Starting child session",
		task: sanitizeActivityText(input.displayTask ?? input.task, 2000),
		...(brief ? { brief } : {}),
		...(reviewFiles?.length ? { reviewFiles } : {}),
	};
}

export function registerChildContext(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	bot: BotDefinition,
	runCtx: RunContext,
): void {
	const state = getRuntimeState();
	state.runContexts.set(runCtx.sessionId, runCtx);
	state.parentBridges.set(runCtx.sessionId, {
		parentSessionId: runCtx.parentSessionId,
		hasUI: ctx.hasUI,
		ui: ctx.hasUI ? ctx.ui : undefined,
		sendSteer: (text) => pi.sendUserMessage(`[subagent ${bot.id}] ${text}`, { deliverAs: "followUp" }),
	});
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
	resumeSessionFile?: string;
}): Promise<ChildSessionHandle> {
	const { pi, ctx, runCtx, agentDir, resumeSessionFile } = options;
	if (runCtx.sessionId !== `child-${runCtx.runId}` && !resumeSessionFile) {
		throw new Error(`No persisted session file is available for session ${runCtx.sessionId}.`);
	}
	const sessionDir = resolve(agentDir, "pi-bots", "child-sessions");
	const validatedResume = resumeSessionFile ? validateResumePath(resumeSessionFile, sessionDir) : undefined;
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
	const sessionManager = validatedResume
		? SessionManager.open(validatedResume, sessionDir, runCtx.cwd)
		: SessionManager.create(runCtx.cwd, sessionDir);
	const { session } = await createAgentSession({
		model: nativeModel(ctx, runCtx.bot.model),
		cwd: runCtx.cwd,
		agentDir,
		tools: runCtx.bot.tools,
		resourceLoader: loader,
		settingsManager: childSettings,
		sessionManager,
	});
	await bindNativeChildExtensions(session, runCtx, ctx.hasUI ? ctx.ui : undefined);
	const tracker = trackAssistantMessages(session);
	return {
		sessionId: session.sessionId,
		get sessionFile() {
			return sessionManager.getSessionFile();
		},
		prompt: (text) => session.prompt(text),
		steer: async (text) => {
			await session.steer(text);
		},
		followUp: async (text) => {
			await session.followUp(text);
		},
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

function validateHostResumePath(path: string, agentDir: string): string {
	const resolved = resolve(path);
	const roots = [resolve(agentDir, "pi-bots", "child-sessions"), resolve(agentDir, "sessions-subagents")];
	if (path && !path.includes("\0") && isAbsolute(path) && !path.split(/[\\/]/).includes("..")) {
		for (const root of roots) {
			const rel = relative(root, resolved);
			if (rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
				return validateResumePath(resolved, root);
			}
		}
	}
	throw new Error("resumeSessionFile must be inside the isolated bot child session directory.");
}

export async function spawnChildSession(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	runCtx: RunContext;
	promptSegments: string[];
	continueRunId?: string;
	resumeSessionFile?: string;
	agentDir: string;
}): Promise<ChildSessionHandle> {
	const { pi, ctx, runCtx, promptSegments, continueRunId, resumeSessionFile, agentDir } = options;
	const validatedResume = resumeSessionFile ? validateHostResumePath(resumeSessionFile, agentDir) : undefined;
	const hostSpawn = await requestSingle<ChildSessionSpawnResult<ChildSessionHandle>>(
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
			sessionId: runCtx.sessionId,
			...(validatedResume ? { resumeSessionFile: validatedResume } : {}),
		},
	);
	if (hostSpawn.claimed && hostSpawn.value?.session) {
		return {
			...hostSpawn.value.session,
			sessionFile: hostSpawn.value.session.sessionFile ?? hostSpawn.value.sessionFile,
			resumeSessionFile: validatedResume ?? hostSpawn.value.session.resumeSessionFile,
		};
	}
	return createNativeChildSession({
		pi,
		ctx,
		runCtx,
		agentDir,
		resumeSessionFile,
	});
}
