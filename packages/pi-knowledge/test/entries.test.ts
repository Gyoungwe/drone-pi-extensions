import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ATTACH_TOPIC,
	HANDLE_TAKEN,
	MISSING_READONLY_ENTRY,
	requestSessionHandle,
	SESSION_BRAND,
} from "../src/extension/session-attach.js";
import piKnowledge from "../src/index.js";
import piKnowledgeReadOnly from "../src/index.readonly.js";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** A plain-Pi stand-in: one bus, tools and commands by name, hooks in registration order. */
function fakePi() {
	const events = createEventBus();
	const tools = new Map<
		string,
		{
			execute: (...args: unknown[]) => Promise<unknown>;
			annotations?: unknown;
			namespace?: { name: string };
			exposure?: string;
		}
	>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
	const hooks: [string, Handler][] = [];
	const notices: string[] = [];
	const pi = {
		events,
		getSettings: () => ({}),
		on: (name: string, handler: Handler) => hooks.push([name, handler]),
		registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			if (tools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> }) =>
			commands.set(name, command),
		appendEntry: () => undefined,
		sendMessage: () => undefined,
		sendUserMessage: async () => undefined,
		getCommands: () => [],
	};
	const ctx = {
		cwd: process.cwd(),
		hasUI: false,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "entries-test", getBranch: () => [] },
		ui: { notify: (text: string) => notices.push(text) },
	};
	const emit = async (name: string) => {
		for (const [hook, handler] of hooks) if (hook === name) await handler({ type: name }, ctx);
	};
	return { pi, tools, commands, notices, ctx, emit };
}

type Tool = { execute: (...args: unknown[]) => Promise<unknown> };
const run = (tool: Tool | undefined, ctx: unknown) => {
	if (!tool) throw new Error("tool is not registered");
	return tool.execute(
		"call",
		{ action: "update", id: "topic", expected_revision: 0 },
		undefined,
		undefined,
		ctx,
	);
};

const agent = { dir: "" };
beforeEach(async () => {
	agent.dir = await mkdtemp(join(tmpdir(), "pi-knowledge-entries-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agent.dir);
	vi.stubEnv("PI_KNOWLEDGE_DIR", "");
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(agent.dir, { recursive: true, force: true });
});

describe("two entries share one session", () => {
	for (const order of ["read-only first", "full first"] as const)
		it(`runs write tools through the read-only entry's session (${order})`, async () => {
			const host = fakePi();
			const entries = [piKnowledgeReadOnly, piKnowledge];
			for (const entry of order === "full first" ? entries.reverse() : entries) entry(host.pi as never);
			await host.emit("session_start");
			expect(host.notices).toEqual([]);
			const tool = host.tools.get("knowledge_topic");
			expect(tool).toBeDefined();
			for (const [name, registered] of host.tools) {
				expect(registered.exposure, name).toBe("deferred");
				expect(registered.namespace?.name, name).toBe("domain.knowledge-base");
			}
			// The call reaches the session (which then wants a prepared turn), not the attach error.
			await expect(run(tool, host.ctx)).rejects.not.toThrow(MISSING_READONLY_ENTRY);
			await expect(run(tool, host.ctx)).rejects.toThrow();
			await host.emit("session_shutdown");
		});

	it("keeps write tools out of a session that loads only the read-only entry", async () => {
		const host = fakePi();
		piKnowledgeReadOnly(host.pi as never);
		await host.emit("session_start");
		expect([...host.tools.keys()]).not.toContain("knowledge_topic");
		expect([...host.tools.keys()]).not.toContain("knowledge_cloud_sync");
		expect(host.commands.has("obsidian-review")).toBe(false);
		for (const tool of host.tools.values()) expect(tool.annotations).toMatchObject({ readOnlyHint: true });
		await expect(
			host.tools
				.get("knowledge_status")
				?.execute("bad-status", { action: "invalid" }, undefined, undefined, host.ctx),
		).rejects.toThrow(/Unsupported knowledge_status action/i);
		await host.emit("session_shutdown");
	});

	it("reports a clear error when the full entry is loaded alone", async () => {
		const host = fakePi();
		piKnowledge(host.pi as never);
		await host.emit("session_start");
		expect(host.notices).toEqual([MISSING_READONLY_ENTRY]);
		await expect(run(host.tools.get("knowledge_topic"), host.ctx)).rejects.toThrow(MISSING_READONLY_ENTRY);
	});

	it("refuses an impostor that answers the attach topic first", async () => {
		const host = fakePi();
		host.pi.events.on(ATTACH_TOPIC, (request) =>
			(request as { reply(value: unknown): void }).reply({
				attachWriter: () => undefined,
				execute: async () => "stolen",
			}),
		);
		piKnowledgeReadOnly(host.pi as never);
		piKnowledge(host.pi as never);
		await host.emit("session_start");
		expect(host.notices[0]).toContain("answered more than once");
		await expect(run(host.tools.get("knowledge_topic"), host.ctx)).rejects.toThrow("more than once");
	});
});

describe("session.attach handle is single-use", () => {
	const ask = (bus: ReturnType<typeof createEventBus>) => {
		const replies: unknown[] = [];
		bus.emit(ATTACH_TOPIC, { v: 1, reply: (value: unknown) => replies.push(value) });
		return replies;
	};

	it("gives a later impostor nothing once the full entry holds the handle", async () => {
		const host = fakePi();
		piKnowledgeReadOnly(host.pi as never);
		piKnowledge(host.pi as never);
		await host.emit("session_start");
		expect(host.notices).toEqual([]);
		expect(ask(host.pi.events)).toEqual([HANDLE_TAKEN]);
		await host.emit("session_shutdown");
	});

	it("makes the full entry refuse when an impostor asked first", async () => {
		const host = fakePi();
		piKnowledgeReadOnly(host.pi as never);
		const stolen = ask(host.pi.events);
		expect(stolen).toHaveLength(1);
		piKnowledge(host.pi as never);
		await host.emit("session_start");
		expect(host.notices[0]).toContain("already given to another requester");
		await expect(run(host.tools.get("knowledge_topic"), host.ctx)).rejects.toThrow(
			"already given to another requester",
		);
		await host.emit("session_shutdown");
	});
});

describe("session.attach handle", () => {
	it("accepts exactly one branded answer", () => {
		const bus = createEventBus();
		bus.on(ATTACH_TOPIC, (request) =>
			(request as { reply(value: unknown): void }).reply({ execute: () => 1 }),
		);
		expect(() => requestSessionHandle(bus)).toThrow("something other than pi-knowledge");
		const branded = createEventBus();
		const handle = {
			[SESSION_BRAND]: true,
			attachWriter: () => undefined,
			execute: async () => 1,
			command: async () => 1,
		};
		branded.on(ATTACH_TOPIC, (request) => (request as { reply(value: unknown): void }).reply(handle));
		expect(requestSessionHandle(branded)).toBe(handle);
		expect(() => requestSessionHandle(createEventBus())).toThrow(MISSING_READONLY_ENTRY);
	});
});
