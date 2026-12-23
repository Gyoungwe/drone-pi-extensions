import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";

export function must<T>(value: T | undefined, label = "value"): T {
	if (value === undefined) throw new Error(`Expected ${label} to be defined`);
	return value;
}

export interface FakeHost {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	tools: Map<string, ToolDefinition>;
	commands: Map<
		string,
		{ description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> }
	>;
	handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown>>;
	entries: Array<{ customType: string; data: unknown }>;
	messages: unknown[];
	customMessages: Array<{ message: unknown; options?: unknown }>;
	userMessages: Array<{ text: string; options?: unknown }>;
	notifications: Array<{ text: string; level?: string }>;
	activeTools: string[];
	confirmResults: boolean[];
	selectResults: Array<string | undefined>;
	inputResults: Array<string | undefined>;
	emitHook: (name: string, event: unknown) => Promise<unknown[]>;
}

interface HostBuckets {
	events: ReturnType<typeof createEventBus>;
	tools: Map<string, ToolDefinition>;
	commands: Map<
		string,
		{ description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> }
	>;
	handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown>>;
	entries: Array<{ customType: string; data: unknown }>;
	messages: unknown[];
	customMessages: Array<{ message: unknown; options?: unknown }>;
	userMessages: Array<{ text: string; options?: unknown }>;
	notifications: Array<{ text: string; level?: string }>;
	activeTools: string[];
	confirmResults: boolean[];
	selectResults: Array<string | undefined>;
	inputResults: Array<string | undefined>;
}

function buildFakePi(buckets: HostBuckets, extraTools: string[]): ExtensionAPI {
	return {
		events: buckets.events,
		on(event: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) {
			const list = buckets.handlers.get(event) ?? [];
			list.push(handler);
			buckets.handlers.set(event, list);
			return () => {
				const idx = list.indexOf(handler);
				if (idx >= 0) list.splice(idx, 1);
			};
		},
		registerTool(def: ToolDefinition) {
			buckets.tools.set(def.name, def);
		},
		registerCommand(
			name: string,
			def: { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> },
		) {
			buckets.commands.set(name, def);
		},
		appendEntry(customType: string, data: unknown) {
			buckets.entries.push({ customType, data });
		},
		sendMessage(msg: unknown, opts?: unknown) {
			buckets.messages.push(msg);
			buckets.customMessages.push({ message: msg, options: opts });
		},
		sendUserMessage(text: string, opts?: unknown) {
			buckets.userMessages.push({ text, options: opts });
		},
		getAllTools() {
			return [
				...[...buckets.tools.keys()].map((name) => ({ name })),
				...extraTools.map((name) => ({ name })),
			];
		},
		setActiveTools(names: string[]) {
			buckets.activeTools.splice(0, buckets.activeTools.length, ...names);
		},
		setModel: async () => true,
		getSettings: () => ({}),
	} as unknown as ExtensionAPI;
}

function buildFakeCtx(
	buckets: HostBuckets,
	options: { cwd: string; sessionId: string; projectTrusted: boolean; hasUI: boolean },
): ExtensionContext {
	return {
		cwd: options.cwd,
		hasUI: options.hasUI,
		isProjectTrusted: () => options.projectTrusted,
		sessionManager: {
			getSessionId: () => options.sessionId,
			getBranch: () =>
				buckets.entries.map((entry) => ({ type: "custom", customType: entry.customType, data: entry.data })),
		},
		ui: {
			confirm: async () => buckets.confirmResults.shift() ?? true,
			select: async () => buckets.selectResults.shift(),
			input: async () => buckets.inputResults.shift(),
			notify: (text: string, level?: string) => {
				buckets.notifications.push({ text, level });
			},
		},
	} as unknown as ExtensionContext;
}

export function createFakeHost(options: {
	cwd: string;
	sessionId?: string;
	projectTrusted?: boolean;
	hasUI?: boolean;
	extraTools?: string[];
	events?: ReturnType<typeof createEventBus>;
}): FakeHost {
	const buckets: HostBuckets = {
		events: options.events ?? createEventBus(),
		tools: new Map(),
		commands: new Map(),
		handlers: new Map(),
		entries: [],
		messages: [],
		customMessages: [],
		userMessages: [],
		notifications: [],
		activeTools: [],
		confirmResults: [],
		selectResults: [],
		inputResults: [],
	};
	const pi = buildFakePi(buckets, options.extraTools ?? []);
	const ctx = buildFakeCtx(buckets, {
		cwd: options.cwd,
		sessionId: options.sessionId ?? "sess-main-1",
		projectTrusted: options.projectTrusted ?? true,
		hasUI: options.hasUI ?? true,
	});
	async function emitHook(name: string, event: unknown): Promise<unknown[]> {
		const list = buckets.handlers.get(name) ?? [];
		const out: unknown[] = [];
		for (const fn of list) out.push(await fn(event, ctx));
		return out;
	}
	return { pi, ctx, ...buckets, emitHook };
}
