import type { ActiveToolCall, SubagentActivityEvent, SubagentUpdateDetails } from "../types.js";

const MAX_RECENT_ACTIVITIES = 12;
const MAX_ACTIVE_TOOLS = 24;
const MAX_ARGUMENT_LENGTH = 160;
const MAX_MESSAGE_LENGTH = 240;
const DEFAULT_UPDATE_THROTTLE_MS = 300;
const SENSITIVE_KEY = /token|secret|pass(?:word|wd)|api[-_]?key|auth|cookie|credential|private[-_]?key/i;
const CREDENTIAL_VALUE =
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9_]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bglpat-[A-Za-z0-9_-]{8,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAIza[A-Za-z0-9_-]{12,}|\bBasic\s+[A-Za-z0-9+/=]{12,}|https?:\/\/[^/\s:@]+:[^@/\s]+@/gi;
const CREDENTIAL_ASSIGNMENT =
	/(?:\{\{PASSWORD_[^}]+\}\}|\b(?:token|secret|pass(?:word|wd)|api[-_]?key|auth(?:orization)?|cookie|credential|private[-_]?key))["']?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

export interface ChildActivitySession {
	subscribe?: (listener: (event: unknown) => void) => () => void;
}

export interface ChildActivitySnapshot {
	stepCount: number;
	currentAction?: string;
	activeToolCall?: ActiveToolCall;
	activity?: SubagentActivityEvent;
	recentActivities: SubagentActivityEvent[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (value !== null && typeof value === "object" && !Array.isArray(value))
		return value as Record<string, unknown>;
	return undefined;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function clip(value: string, limit: number): string {
	const compact = value.replaceAll(/\s+/g, " ").trim();
	return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

function redactText(value: string): string {
	return value
		.replaceAll(CREDENTIAL_VALUE, "[redacted]")
		.replaceAll(CREDENTIAL_ASSIGNMENT, "credential=[redacted]");
}

function safeValue(value: unknown, depth = 0): string {
	if (typeof value === "string") return clip(redactText(value), 110);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (value === null) return "null";
	if (depth >= 2 && typeof value === "object") return "…";
	if (Array.isArray(value))
		return value
			.slice(0, 4)
			.map((item) => safeValue(item, depth + 1))
			.join(", ");
	const record = asRecord(value);
	if (!record) return "";
	return Object.entries(record)
		.slice(0, 6)
		.map(([key, entry]) =>
			SENSITIVE_KEY.test(key) ? "sensitive=[redacted]" : `${clip(key, 32)}=${safeValue(entry, depth + 1)}`,
		)
		.join(", ");
}

function stringArg(args: Record<string, unknown>, keys: string[]): string | undefined {
	return keys.map((key) => text(args[key])).find((value) => value !== undefined);
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
	const record = asRecord(args);
	const normalizedName = toolName.toLowerCase();
	const path = record ? stringArg(record, ["path", "file", "filePath"]) : undefined;
	const command = record ? stringArg(record, ["command", "cmd", "script"]) : undefined;
	const host = record ? stringArg(record, ["host", "hostname", "target"]) : undefined;
	let summary: string;
	if (normalizedName === "read" && path) {
		summary = `Read ${path}`;
	} else if ((normalizedName === "bash" || normalizedName === "shell") && command) {
		summary = `Bash ${command}`;
	} else if (normalizedName === "ssh" && command) {
		summary = `Ssh${host ? ` ${host}:` : ""} ${command}`;
	} else {
		const details = safeValue(args);
		summary = details ? `${toolName} ${details}` : toolName;
	}
	return clip(redactText(summary), MAX_ARGUMENT_LENGTH);
}

function visibleTextFromContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => {
			const record = asRecord(part);
			return record?.type === "text" && typeof record.text === "string" ? [record.text] : [];
		})
		.join(" ");
}

const eventTime = (): string => new Date().toISOString();

export function sanitizeActivityText(value: string, limit: number): string {
	return clip(redactText(value), limit);
}

interface ActivityState {
	baseDetails: SubagentUpdateDetails;
	onUpdate: (details: SubagentUpdateDetails, text: string) => void;
	onActivity?: (snapshot: ChildActivitySnapshot) => void;
	activities: SubagentActivityEvent[];
	activeTools: Map<
		string,
		{ startedAt: number; startedAtIso: string; toolName: string; argsSummary: string }
	>;
	throttleMs: number;
	sequence: number;
	stepCount: number;
	assistantText: string;
	messageSequence: number | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
	pending: boolean;
	disposed: boolean;
}

function activityText(activity: SubagentActivityEvent): string {
	const action =
		activity.kind === "message"
			? (activity.text ?? "Assistant progress")
			: (activity.argsSummary ?? activity.toolName ?? "tool");
	return activity.kind === "tool" && activity.status !== "running"
		? `${action} ${activity.status === "error" ? "failed" : "completed"}`
		: action;
}

function snapshot(state: ActivityState): ChildActivitySnapshot {
	const latest = state.activities.at(-1);
	const currentTool = [...state.activeTools.entries()].at(-1);
	const activeTool = currentTool?.[1];
	const currentAction = activeTool ? activeTool.argsSummary : latest ? activityText(latest) : undefined;
	return {
		stepCount: state.stepCount,
		...(currentAction ? { currentAction: clip(currentAction, MAX_MESSAGE_LENGTH) } : {}),
		...(activeTool && currentTool
			? {
					activeToolCall: {
						toolCallId: currentTool[0],
						toolName: activeTool.toolName,
						startedAt: activeTool.startedAtIso,
					},
				}
			: {}),
		...(latest ? { activity: { ...latest } } : {}),
		recentActivities: state.activities.map((activity) => ({ ...activity })),
	};
}

function publish(state: ActivityState): void {
	const latest = state.activities.at(-1);
	if (state.disposed || !latest) return;
	state.onUpdate({ ...state.baseDetails, ...snapshot(state) }, activityText(latest));
	state.onActivity?.(snapshot(state));
}

function flush(state: ActivityState): void {
	if (state.timer) clearTimeout(state.timer);
	state.timer = undefined;
	if (!state.pending) return;
	state.pending = false;
	publish(state);
}

function schedule(state: ActivityState): void {
	state.pending = true;
	if (state.timer) return;
	state.timer = setTimeout(() => {
		state.timer = undefined;
		flush(state);
	}, state.throttleMs);
}

function putActivity(
	state: ActivityState,
	activity: Omit<SubagentActivityEvent, "seq">,
	key?: string,
): SubagentActivityEvent {
	const index = state.activities.findIndex((existing) =>
		key
			? existing.kind === "tool" && existing.toolCallId === key
			: existing.kind === "message" && existing.seq === state.messageSequence,
	);
	if (index >= 0) state.activities.splice(index, 1);
	const next = { ...activity, seq: ++state.sequence };
	state.activities.push(next);
	if (state.activities.length > MAX_RECENT_ACTIVITIES) state.activities.shift();
	if (next.kind === "message") state.messageSequence = next.seq;
	return next;
}

function emitImmediate(
	state: ActivityState,
	activity: Omit<SubagentActivityEvent, "seq">,
	key?: string,
): void {
	flush(state);
	putActivity(state, activity, key);
	publish(state);
}

function onToolStart(state: ActivityState, event: Record<string, unknown>): void {
	const toolCallId = sanitizeActivityText(text(event.toolCallId) ?? "", 120);
	const toolName = sanitizeActivityText(text(event.toolName) ?? "", 80);
	if (!toolCallId || !toolName) return;
	const argsSummary = summarizeToolArgs(toolName, event.args);
	state.stepCount += 1;
	state.activeTools.delete(toolCallId);
	state.activeTools.set(toolCallId, {
		startedAt: performance.now(),
		startedAtIso: eventTime(),
		toolName,
		argsSummary,
	});
	if (state.activeTools.size > MAX_ACTIVE_TOOLS) {
		const oldest = state.activeTools.keys().next().value;
		if (oldest) state.activeTools.delete(oldest);
	}
	emitImmediate(
		state,
		{
			kind: "tool",
			toolCallId,
			toolName,
			argsSummary,
			status: "running",
			occurredAt: eventTime(),
		},
		toolCallId,
	);
}

function onToolUpdate(state: ActivityState, event: Record<string, unknown>): void {
	const toolCallId = sanitizeActivityText(text(event.toolCallId) ?? "", 120);
	const previous = toolCallId ? state.activeTools.get(toolCallId) : undefined;
	if (!toolCallId || !previous) return;
	const toolName = sanitizeActivityText(text(event.toolName) ?? previous.toolName, 80);
	const argsSummary = summarizeToolArgs(toolName, event.args);
	state.activeTools.set(toolCallId, { ...previous, toolName, argsSummary });
	putActivity(
		state,
		{
			kind: "tool",
			toolCallId,
			toolName,
			argsSummary,
			status: "running",
			durationMs: Math.max(0, performance.now() - previous.startedAt),
			occurredAt: eventTime(),
		},
		toolCallId,
	);
	schedule(state);
}

function onToolEnd(state: ActivityState, event: Record<string, unknown>): void {
	const toolCallId = sanitizeActivityText(text(event.toolCallId) ?? "", 120);
	const previous = toolCallId ? state.activeTools.get(toolCallId) : undefined;
	const toolName = sanitizeActivityText(text(event.toolName) ?? previous?.toolName ?? "", 80);
	if (!toolCallId || !toolName) return;
	const suppliedDuration = event.durationMs;
	const durationMs =
		typeof suppliedDuration === "number" && Number.isFinite(suppliedDuration) && suppliedDuration >= 0
			? suppliedDuration
			: previous
				? Math.max(0, performance.now() - previous.startedAt)
				: undefined;
	state.activeTools.delete(toolCallId);
	emitImmediate(
		state,
		{
			kind: "tool",
			toolCallId,
			toolName,
			...(previous?.argsSummary ? { argsSummary: previous.argsSummary } : {}),
			status: event.isError === true ? "error" : "done",
			...(durationMs !== undefined ? { durationMs } : {}),
			occurredAt: eventTime(),
		},
		toolCallId,
	);
}

function onMessage(state: ActivityState, event: Record<string, unknown>): void {
	const message = asRecord(event.message);
	if (message?.role !== "assistant") return;
	if (event.type === "message_start") {
		state.assistantText = "";
		state.messageSequence = undefined;
		return;
	}
	if (event.type === "message_update") {
		const update = asRecord(event.assistantMessageEvent);
		const delta = update?.type === "text_delta" ? text(update.delta) : undefined;
		if (!delta) return;
		state.assistantText = sanitizeActivityText(`${state.assistantText}${delta}`, MAX_MESSAGE_LENGTH);
		putActivity(state, {
			kind: "message",
			text: state.assistantText,
			status: "running",
			occurredAt: eventTime(),
		});
		schedule(state);
		return;
	}
	const summary = sanitizeActivityText(
		visibleTextFromContent(message.content) || state.assistantText,
		MAX_MESSAGE_LENGTH,
	);
	if (!summary) return;
	state.assistantText = summary;
	putActivity(state, { kind: "message", text: summary, status: "done", occurredAt: eventTime() });
	schedule(state);
}

function onEvent(state: ActivityState, rawEvent: unknown): void {
	const event = asRecord(rawEvent);
	if (!event || state.disposed) return;
	if (event.type === "tool_execution_start") onToolStart(state, event);
	else if (event.type === "tool_execution_update") onToolUpdate(state, event);
	else if (event.type === "tool_execution_end") onToolEnd(state, event);
	else if (
		event.type === "message_start" ||
		event.type === "message_update" ||
		event.type === "message_end"
	) {
		onMessage(state, event);
	}
}

export function observeChildSessionActivity(
	options: Pick<ActivityState, "baseDetails" | "onUpdate"> & {
		session: ChildActivitySession;
		onActivity?: ActivityState["onActivity"];
		throttleMs?: number;
	},
) {
	const state: ActivityState = {
		baseDetails: options.baseDetails,
		onUpdate: options.onUpdate,
		onActivity: options.onActivity,
		activities: [],
		activeTools: new Map(),
		throttleMs: options.throttleMs ?? DEFAULT_UPDATE_THROTTLE_MS,
		sequence: 0,
		stepCount: 0,
		assistantText: "",
		messageSequence: undefined,
		timer: undefined,
		pending: false,
		disposed: false,
	};
	const unsubscribe = options.session.subscribe?.((event) => onEvent(state, event));
	return {
		flush: () => flush(state),
		snapshot: () => snapshot(state),
		unsubscribe: () => {
			if (state.disposed) return;
			state.disposed = true;
			if (state.timer) clearTimeout(state.timer);
			state.timer = undefined;
			state.pending = false;
			unsubscribe?.();
		},
	};
}
