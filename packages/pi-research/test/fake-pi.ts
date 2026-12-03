import piResearch from "../src/index.js";
import piResearchReadOnly from "../src/index.readonly.js";

type ToolResult = { content: { text: string }[]; details: Record<string, unknown> };
export type FakeTool = {
	name: string;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
	namespace?: { name: string };
	exposure?: string;
	execute(id: string, params: unknown, signal: unknown, update: unknown, ctx: unknown): Promise<ToolResult>;
};

/**
 * Plain Pi as the two entries see it: one bus shared by every extension, merged settings, and a
 * session branch that records each tool result the way Pi persists it.
 */
export function fakePi({
	cwd,
	settings = {},
	confirm = async () => true,
	hasUI = true,
	entries = "both",
}: {
	cwd: string;
	settings?: Record<string, unknown>;
	confirm?: (title: string, message: string) => Promise<boolean>;
	hasUI?: boolean;
	entries?: "both" | "readonly" | "full";
}) {
	const tools = new Map<string, FakeTool>();
	const owners = new Map<string, "full" | "readonly">();
	const listeners = new Map<string, ((data: unknown) => void)[]>();
	const branch: unknown[] = [];
	const asked: { title: string; message: string }[] = [];
	const notified: string[] = [];
	const events = {
		on(channel: string, handler: (data: unknown) => void) {
			listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
			return () =>
				listeners.set(
					channel,
					(listeners.get(channel) ?? []).filter((item) => item !== handler),
				);
		},
		emit(channel: string, data: unknown) {
			for (const handler of listeners.get(channel) ?? []) handler(data);
		},
	};
	const ctx = {
		cwd,
		sessionId: "fake-session",
		hasUI,
		ui: {
			confirm: async (title: string, message: string) => {
				asked.push({ title, message });
				return confirm(title, message);
			},
			notify: (message: string) => notified.push(message),
		},
		sessionManager: { getSessionId: () => "fake-session", getBranch: () => branch },
	};
	// Like Pi, action methods such as getSettings() throw while the factories run.
	const loading = { active: true };
	const hooks = new Map<string, ((event: unknown, context: unknown) => unknown)[]>();
	const api = (owner: "full" | "readonly") => ({
		registerTool(tool: FakeTool) {
			if (tools.has(tool.name))
				throw new Error(`Tool "${tool.name}" conflicts with ${owners.get(tool.name)}`);
			tools.set(tool.name, tool);
			owners.set(tool.name, owner);
		},
		on(event: string, handler: (event: unknown, context: unknown) => unknown) {
			hooks.set(event, [...(hooks.get(event) ?? []), handler]);
		},
		events,
		getSettings: () => {
			if (loading.active) throw new Error("Extension runtime not initialized");
			return settings;
		},
	});
	if (entries !== "full") piResearchReadOnly(api("readonly") as never);
	if (entries !== "readonly") piResearch(api("full") as never);
	loading.active = false;
	async function call(name: string, params: unknown, signal?: AbortSignal) {
		const tool = tools.get(name);
		if (!tool) throw new Error(`Tool ${name} not found`);
		const result = await tool.execute(`call-${branch.length}`, params, signal, undefined, ctx);
		branch.push({
			type: "message",
			message: { role: "toolResult", toolName: name, isError: false, details: result.details },
		});
		return result;
	}
	const fire = async (event: string, payload: unknown = {}) => {
		for (const handler of hooks.get(event) ?? []) await handler(payload, ctx);
	};
	return { tools, owners, events, ctx, call, fire, asked, notified };
}
