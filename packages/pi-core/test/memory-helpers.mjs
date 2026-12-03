import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach } from "vitest";
import { MEMORY_CONTEXT_BRAND } from "../src/memory/context.ts";

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

export async function tempDir(prefix = "pi-core-memory-") {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** The answer a harness gives on `pi-core:memory.context`. */
export function branded(author, extra = {}) {
	return { [MEMORY_CONTEXT_BRAND]: true, v: 1, author, ...extra };
}

/** A Pi host with a real event bus, session entries and settings pointing global memory at a temp dir. */
export async function memoryHost({ trusted = true } = {}) {
	const project = await tempDir("pi-core-project-");
	const agentDir = await tempDir("pi-core-agent-");
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	cleanups.push(() => {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	});
	const entries = [];
	const tools = new Map();
	const handlers = new Map();
	const events = createEventBus();
	const changes = [];
	events.on("pi-core:memory.changed", (change) => changes.push(change));
	const pi = {
		events,
		getSettings: () => ({}),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		registerTool: (tool) => tools.set(tool.name, tool),
		getAllTools: () => [...tools.values()].map((tool) => ({ name: tool.name })),
		on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
	};
	const ctx = {
		cwd: project,
		hasUI: true,
		isProjectTrusted: () => trusted,
		sessionManager: {
			getSessionId: () => "session-1",
			getSessionFile: () => undefined,
			getBranch: () => entries,
		},
		ui: { notify: () => undefined },
	};
	/** Answer the identity topic for the rest of the test; returns the unsubscribe function. */
	const answer = (value) => events.on("pi-core:memory.context", (request) => request.reply(value));
	const call = async (name, params, context = ctx) => {
		const tool = tools.get(name);
		if (!tool) throw new Error(`tool ${name} is not registered`);
		return tool.execute("call", params, undefined, undefined, context);
	};
	/** Fire `session_start` the way Pi does once every extension has loaded. */
	const start = async () => {
		for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
	};
	return { start, pi, ctx, project, agentDir, entries, tools, handlers, events, changes, answer, call };
}
