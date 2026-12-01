import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { createKnowledgeConfigApi } from "../src/core/config.js";
import createDesktopRuntime from "../src/desktop/runtime.js";

const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// Host child facts carry no root or grant. The package decides from its own binding
// what a read-only child may see, and never offers write commands to a child.

async function harness(subagentPolicy: "none" | "read-local") {
	const root = await realpath(await mkdtemp(join(tmpdir(), "knowledge-child-")));
	roots.push(root);
	await mkdir(join(root, "Vault"));
	const binding = await createKnowledgeConfigApi(undefined, join(root, "state")).saveKnowledgeBinding({
		vault: join(root, "Vault"),
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy,
	});
	const calls: string[] = [];
	const capabilities = {
		async call(name: string): Promise<unknown> {
			calls.push(name);
			if (name === "state.readJson") return { kind: "value", value: binding };
			throw new Error(`Capability not provided: ${name}`);
		},
	};
	return { calls, capabilities };
}

async function register(subagentPolicy: "none" | "read-local", facts: any) {
	const { calls, capabilities } = await harness(subagentPolicy);
	const controller = new AbortController();
	const runtime = await createDesktopRuntime({
		applicationId: "child-test",
		resourcesLifecycle: { dispose: async () => {} },
		resources: [{ kind: "state", handle: "state-root" }],
		signal: controller.signal,
		capabilities,
		events: { changed: () => {} },
	} as any);
	calls.length = 0;
	const session = await runtime.createNativeSession!(facts);
	const readsBeforeRegistration = [...calls];
	const definitions = new Map<string, any>();
	const tools: string[] = [];
	const commands: string[] = [];
	const events = new Set<string>();
	await session.extension({
		events: createEventBus(),
		on: (name: string) => events.add(name),
		registerTool: (tool: any) => {
			tools.push(tool.name);
			definitions.set(tool.name, tool);
		},
		registerCommand: (name: string) => commands.push(name),
		appendEntry: () => undefined,
		getCommands: () => [],
	} as any);
	const context = {
		cwd: "/workspace",
		signal: controller.signal,
		sessionManager: { getSessionId: () => "child-session", getBranch: () => [] },
	};
	const execute = (name: string, input: unknown) =>
		definitions.get(name).execute("call", input, controller.signal, undefined, context);
	const close = async () => {
		await session.dispose();
		await runtime.dispose();
		controller.abort();
	};
	closers.push(close);
	return { session, readsBeforeRegistration, tools, commands, events: [...events], execute };
}

it("a child without file access only labels its answer and never reads the Vault binding", async () => {
	const child = await register("read-local", { kind: "child", readOnly: true, files: "none" });
	expect(child.readsBeforeRegistration).toEqual([]);
	expect(child.tools).toEqual([]);
	expect(child.commands).toEqual([]);
	expect(child.session.toolEffects).toEqual({});
	expect(child.session.commandEffects).toEqual({});
	expect(child.session.projection?.finalize).toBeTypeOf("function");
	expect(child.session.projection?.finalizeEffect).toBe("read");
	for (const event of child.events)
		if (event !== "session_shutdown") expect(child.session.eventEffects?.[event]).toBe("read");
});

it("a read child is created without a live caller and refuses Vault tools while the package policy is none", async () => {
	const child = await register("none", { kind: "child", readOnly: true, files: "read" });
	// No live caller exists while the session is created, so the policy is never read here.
	expect(child.readsBeforeRegistration).toEqual([]);
	expect(child.commands).toEqual([]);
	await expect(child.execute("knowledge_search", { query: "Orchid" })).rejects.toThrow(
		"does not allow subagent reads",
	);
});

it("a read-local child gets the read-only interface, all declared read, and no write command", async () => {
	const child = await register("read-local", { kind: "child", readOnly: true, files: "read" });
	const manifest = JSON.parse(await readFile(new URL("../plugin.manifest.json", import.meta.url), "utf8"));
	expect(child.readsBeforeRegistration).toEqual([]);
	expect(child.tools).toEqual(expect.arrayContaining(["knowledge_status", "knowledge_search"]));
	for (const tool of child.tools) {
		expect(manifest.tools).toContain(tool);
		expect(child.session.toolEffects?.[tool]).toBe("read");
	}
	expect(child.commands).toEqual([]);
	// Every hook the read-only interface registers is declared read: a child session cannot obtain write effects.
	for (const event of child.events)
		if (event !== "session_shutdown") expect(child.session.eventEffects?.[event]).toBe("read");
	// The policy allows reads, so the tool proceeds past the gate to the real capabilities.
	await expect(child.execute("knowledge_search", { query: "Orchid" })).rejects.not.toThrow(
		"does not allow subagent reads",
	);
});

it("a read child registers exactly the read-only tool set and none of the write tools", async () => {
	const child = await register("read-local", { kind: "child", readOnly: true, files: "read" });
	expect([...child.tools].sort()).toEqual(
		[
			"knowledge_status",
			"knowledge_search",
			"knowledge_health_check",
			"knowledge_tidy_plan",
			"research_prepare_knowledge",
			"research_topics",
			"research_resume_topic",
			"research_read_knowledge",
			"research_restore_evidence",
			"research_search_knowledge",
			"research_check_answer",
			"research_task_status",
			"research_search_explainers",
			"research_knowledge_status",
			"research_wiki_review_status",
		].sort(),
	);
	expect(Object.keys(child.session.toolEffects ?? {}).sort()).toEqual([...child.tools].sort());
	for (const tool of [
		"research_update_topic",
		"research_archive_topic",
		"research_maintain_knowledge",
		"research_delegate_knowledge",
		"research_archive_explainer",
		"research_propose_wiki_update",
	])
		expect(child.tools).not.toContain(tool);
	// Past the package policy gate, the status tool goes to the host session facts like the other read tools.
	await expect(child.execute("research_wiki_review_status", {})).rejects.toThrow("session.inspect");
});

it("the primary session keeps its full interface and write commands", async () => {
	const primary = await register("read-local", { kind: "primary", readOnly: false });
	expect(primary.commands).toEqual(["obsidian-review"]);
});
