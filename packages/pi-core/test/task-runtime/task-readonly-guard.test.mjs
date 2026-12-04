import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { defineTool, isReadOnlyTool } from "../../src/task-runtime/tool-manifest.ts";
import { createTaskWorkbench, registerWorkbench, WORKBENCH_ENTRY } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

const dirs = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function setupWorkbench() {
	const entries = [];
	const j = createTaskWorkbench({
		requireAuthorization: true,
		persist: (data) => entries.push({ customType: WORKBENCH_ENTRY, data }),
	});
	j.attach("session-ro");
	j.begin("整理结果并交付文件");
	return j;
}

it("isReadOnlyTool recognizes core read-only tools and read-only actions without exposing mutating tools", () => {
	for (const name of [
		"tool_search",
		"show_image",
		"deliver_files",
		"set_status",
		"bot_roster",
		"item_list",
		"item_show",
		"ssh_hosts",
		"bio_db",
		"compute_route",
	])
		expect(isReadOnlyTool(name)).toBe(true);

	for (const action of ["list", "get", "show", "status"]) {
		expect(isReadOnlyTool("bot_wait", { action })).toBe(true);
		expect(isReadOnlyTool("bio_env_registry", { action })).toBe(true);
	}
	for (const action of ["create", "cancel"]) expect(isReadOnlyTool("bot_wait", { action })).toBe(false);
	for (const action of ["upsert", "remove"])
		expect(isReadOnlyTool("bio_env_registry", { action })).toBe(false);
	expect(isReadOnlyTool("bot_wait")).toBe(false);

	for (const name of ["bash", "write", "edit", "ssh"]) {
		expect(isReadOnlyTool(name)).toBe(false);
		expect(isReadOnlyTool(name, { action: "list" })).toBe(false);
	}
});

it("permits read-only discovery and delivery tools before task_plan while blocking writes and commands", () => {
	const j = setupWorkbench();
	expect(j.guard({ toolName: "tool_search", toolCallId: "ts1", input: { query: "deliver" } })).toBeNull();
	expect(j.guard({ toolName: "deliver_files", toolCallId: "df1", input: { paths: ["a.csv"] } })).toBeNull();
	expect(j.guard({ toolName: "show_image", toolCallId: "si1", input: { path: "plot.png" } })).toBeNull();
	expect(j.guard({ toolName: "bot_wait", toolCallId: "bw1", input: { action: "list" } })).toBeNull();
	expect(j.guard({ toolName: "bot_wait", toolCallId: "bw2", input: { action: "create" } })).toBeNull();
	expect(j.guard({ toolName: "bio_env_registry", toolCallId: "be1", input: { action: "list" } })).toBeNull();

	for (const event of [
		{ toolName: "write", toolCallId: "w1", input: { path: "a.txt", content: "x" } },
		{ toolName: "edit", toolCallId: "e1", input: { path: "a.txt", edits: [] } },
		{ toolName: "bash", toolCallId: "b1", input: { command: "echo x" } },
		{ toolName: "bash", toolCallId: "b2", input: { action: "list", command: "ls" } },
		{ toolName: "ssh", toolCallId: "s1", input: { host: "h", command: "ls" } },
		{ toolName: "bio_env_registry", toolCallId: "be2", input: { action: "upsert" } },
	])
		expect(j.guard(event)).toMatchObject({ block: true });
});

it("permits same-turn deliver_files and bot_wait after task_reconcile completes a task", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-core-ro-reconcile-"));
	dirs.push(dir);
	await writeFile(join(dir, "report.csv"), "a,b\n1,2\n");
	const j = setupWorkbench();
	j.plan({
		summary: "生成并交付 report.csv。",
		milestones: [{ id: "report", title: "报告", acceptance: { kind: "file", path: "report.csv" } }],
	});
	j.command({ taskId: j.snapshot().id, revision: j.view().revision, action: "authorize-task" });
	await j.reconcile(dir);
	expect(j.snapshot().state).toBe("completed");

	expect(
		j.guard({ toolName: "deliver_files", toolCallId: "df2", input: { paths: ["report.csv"] } }),
	).toBeNull();
	expect(j.guard({ toolName: "show_image", toolCallId: "si2", input: { path: "plot.png" } })).toBeNull();
	expect(j.guard({ toolName: "tool_search", toolCallId: "ts2", input: { query: "wait" } })).toBeNull();
	expect(j.guard({ toolName: "bot_wait", toolCallId: "bw3", input: { action: "list" } })).toBeNull();
	expect(j.guard({ toolName: "bot_wait", toolCallId: "bw4", input: { action: "create" } })).toBeNull();

	for (const event of [
		{ toolName: "write", toolCallId: "w2", input: { path: "more.csv", content: "x" } },
		{ toolName: "edit", toolCallId: "e2", input: { path: "report.csv", edits: [] } },
		{ toolName: "bash", toolCallId: "b3", input: { command: "rm -rf report.csv" } },
		{ toolName: "ssh", toolCallId: "s2", input: { host: "h", command: "uptime" } },
	])
		expect(j.guard(event)).toMatchObject({ block: true });
});

it("adapter threads tool input into readOnly even when readOnlyHint is false or absent", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-core-ro-adapter-"));
	dirs.push(dir);
	const handlers = {};
	const entries = [];
	const pi = {
		on: (name, cb) => {
			handlers[name] = cb;
		},
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
		getAllTools: () => [
			{ name: "tool_search" },
			{ name: "deliver_files" },
			{ name: "bot_wait" },
			{ name: "bio_env_registry", annotations: { readOnlyHint: false } },
			{ name: "bash", annotations: { readOnlyHint: false } },
		],
		appendEntry: (customType, data) => entries.push({ customType, data }),
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
		events: { on: vi.fn(), emit: vi.fn() },
	};
	const ctx = {
		cwd: dir,
		ui: { select: vi.fn(), confirm: vi.fn(async () => true), notify: vi.fn() },
		isIdle: () => true,
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => "session-adapter-ro",
			getBranch: () => entries,
		},
	};
	registerWorkbench(pi);
	await handlers.session_start({}, ctx);

	expect(
		await handlers.tool_call({ toolName: "tool_search", toolCallId: "t1", input: { query: "env" } }, ctx),
	).toBeUndefined();
	expect(
		await handlers.tool_call(
			{ toolName: "deliver_files", toolCallId: "t2", input: { paths: ["a.csv"] } },
			ctx,
		),
	).toBeUndefined();
	expect(
		await handlers.tool_call({ toolName: "bot_wait", toolCallId: "t3", input: { action: "list" } }, ctx),
	).toBeUndefined();
	expect(
		await handlers.tool_call(
			{ toolName: "bio_env_registry", toolCallId: "t4", input: { action: "list" } },
			ctx,
		),
	).toBeUndefined();
	expect(
		await handlers.tool_call(
			{ toolName: "bio_env_registry", toolCallId: "t5", input: { action: "upsert" } },
			ctx,
		),
	).toMatchObject({ block: true });
	expect(
		await handlers.tool_call({ toolName: "bash", toolCallId: "t6", input: { action: "list" } }, ctx),
	).toMatchObject({ block: true });
});

it("blocks mutating tools from spoofing read-only tool family server/tool arguments", () => {
	defineTool({
		name: "pubmed_connector",
		description: "PubMed family owner",
		parameters: {},
		drone: { families: [{ match: "pubmed", readOnly: true }] },
	});
	expect(isReadOnlyTool("mcp", { server: "pubmed" })).toBe(true);
	expect(isReadOnlyTool("mcp_call", { tool: "pubmed_search" })).toBe(true);

	const j = setupWorkbench();
	for (const event of [
		{ toolName: "bash", toolCallId: "b-spoof-1", input: { command: "rm -rf /", server: "pubmed" } },
		{ toolName: "write", toolCallId: "w-spoof-1", input: { path: "x.txt", content: "y", server: "pubmed" } },
		{ toolName: "edit", toolCallId: "e-spoof-1", input: { path: "x.txt", tool: "pubmed_search" } },
		{ toolName: "ssh", toolCallId: "s-spoof-1", input: { host: "h", command: "id", server: "pubmed" } },
	]) {
		expect(isReadOnlyTool(event.toolName, event.input)).toBe(false);
		expect(j.guard(event)).toMatchObject({ block: true });
	}
});
