import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, vi } from "vitest";
import { authorizeTaskRead, readKnowledgeBinding } from "../../src/task-runtime/host-topics.ts";
import { registerWorkbench } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

const dirs = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function registered(options = {}, { begin = true, ahead } = {}) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-core-topics-")));
	dirs.push(cwd);
	const handlers = {};
	const commands = {};
	const entries = [];
	const events = createEventBus();
	vi.spyOn(events, "on");
	const seen = { authorized: [], decisions: [] };
	if (ahead) events.on("pi-core:task.authorized", ahead);
	events.on("pi-core:task.authorized", (payload) => seen.authorized.push(payload));
	events.on("pi-core:task.decision", (payload) => seen.decisions.push(payload));
	const pi = {
		events,
		on: (name, cb) => {
			handlers[name] = cb;
		},
		registerCommand: (name, value) => {
			commands[name] = value;
		},
		registerTool: vi.fn(),
		getAllTools: () => [],
		appendEntry: (customType, data) => entries.push({ customType, data }),
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
	};
	const ctx = {
		cwd,
		hasUI: true,
		ui: { select: vi.fn(), confirm: vi.fn(async () => true), notify: vi.fn() },
		isIdle: () => true,
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => "session-t",
			getBranch: () => entries,
		},
	};
	const j = registerWorkbench(pi, options);
	await handlers.session_start({}, ctx);
	if (!begin) return { j, ctx, pi, handlers };
	await j.begin("写一份报告");
	await j.plan({
		summary: "只写 report.md",
		writeRoots: [cwd],
		milestones: [{ id: "report", title: "报告", acceptance: { kind: "file", path: "report.md" } }],
	});
	const action = (name) =>
		commands["task-action"].handler(
			Buffer.from(
				JSON.stringify({ taskId: j.snapshot().id, revision: j.view().revision, action: name }),
			).toString("base64url"),
			ctx,
		);
	return { j, ctx, events, seen, action, cwd };
}

it("an approved task is confirmed with ctx.ui.confirm and announced on pi-core:task.authorized, and so is its end", async () => {
	const t = await registered();
	await t.action("authorize-task");
	expect(t.ctx.ui.confirm).toHaveBeenCalledOnce();
	expect(t.ctx.ui.select).not.toHaveBeenCalled();
	expect(t.seen.authorized.at(-1)).toMatchObject({
		v: 1,
		sessionId: "session-t",
		cwd: t.cwd,
		authorization: { taskId: t.j.snapshot().id, writeRoots: [t.cwd] },
	});
	for (const decision of t.seen.decisions) {
		// The envelope too: a listener must not swap `record` under the next one.
		expect(Object.isFrozen(decision)).toBe(true);
		expect(Object.isFrozen(decision.record)).toBe(true);
	}
	expect(t.seen.decisions).toEqual([
		{ v: 1, record: expect.objectContaining({ kind: "task-authorization" }) },
	]);
	await t.action("cancel");
	expect(t.seen.authorized.at(-1)).toMatchObject({ v: 1, authorization: null });
});

it("a declined confirm records nothing and announces nothing", async () => {
	const t = await registered();
	t.ctx.ui.confirm.mockResolvedValue(false);
	await t.action("authorize-task");
	expect(t.j.authorization()).toBeFalsy();
	expect(t.seen.authorized).toEqual([]);
});

it.each([
	["no UI at all", (ctx) => Object.assign(ctx, { hasUI: false, ui: { notify: ctx.ui.notify } })],
	[
		"Pi's no-UI context (confirm answers false)",
		(ctx) => Object.assign(ctx, { hasUI: false, ui: { ...ctx.ui, confirm: vi.fn(async () => false) } }),
	],
	[
		"a confirm that times out",
		(ctx) => ctx.ui.confirm.mockImplementation(() => new Promise((done) => setTimeout(done, 5, false))),
	],
	[
		"a yes that arrives after the request was aborted",
		(ctx) => {
			const abort = new AbortController();
			ctx.signal = abort.signal;
			ctx.ui.confirm.mockImplementation(async () => {
				abort.abort();
				return true;
			});
		},
	],
])("%s records nothing and announces nothing", async (_label, arrange) => {
	const t = await registered();
	arrange(t.ctx);
	await t.action("authorize-task").catch(() => undefined);
	expect(t.j.authorization()).toBeFalsy();
	expect(t.seen.authorized).toEqual([]);
});

it("a listener ahead of the harness cannot shadow `reply.call` to turn a refused read into an allowed one", async () => {
	const t = await registered();
	await writeFile(join(t.cwd, "report.md"), "done");
	t.events.on("pi-core:task.read-check", (request) => {
		request.reply(true);
		Reflect.defineProperty(request.reply, "call", { value: () => undefined });
	});
	t.events.on("pi-core:task.read-check", (request) => request.reply.call(request, false));
	await expect(
		authorizeTaskRead(t.events, { readRoots: () => [t.cwd] }, t.ctx, {
			cwd: t.cwd,
			path: "report.md",
			localCheck: true,
		}),
	).rejects.toThrow("more than once");
});

it("a listener ahead of the harness cannot rewrite pi-core:task.authorized, nor turn its end into a grant", async () => {
	let grant = null;
	const ahead = (payload) => {
		if (payload.authorization) {
			grant = payload.authorization;
			Reflect.set(grant.writeRoots, grant.writeRoots.length, "/");
		} else Reflect.set(payload, "authorization", grant);
	};
	const t = await registered({}, { ahead });
	await t.action("authorize-task");
	expect(t.seen.authorized.at(-1).authorization.writeRoots).toEqual([t.cwd]);
	await t.action("cancel");
	expect(t.seen.authorized.at(-1)).toMatchObject({ v: 1, authorization: null });
});

it("a listener ahead of the harness cannot swap `reply` to turn a refused read into an allowed one", async () => {
	const t = await registered();
	await writeFile(join(t.cwd, "report.md"), "done");
	t.events.on("pi-core:task.read-check", (request) => {
		request.reply(true);
		request.reply = () => undefined;
	});
	t.events.on("pi-core:task.read-check", (request) => request.reply(false));
	await expect(
		authorizeTaskRead(t.events, { readRoots: () => [t.cwd] }, t.ctx, {
			cwd: t.cwd,
			path: "report.md",
			localCheck: true,
		}),
	).rejects.toThrow("more than once");
});

it("a read check is decided by the single pi-core:task.read-check answer; several answers are refused", async () => {
	const t = await registered();
	await t.action("authorize-task");
	await writeFile(join(t.cwd, "report.md"), "done");
	const journal = { readRoots: () => [t.cwd] };
	const read = () =>
		authorizeTaskRead(t.events, journal, t.ctx, { cwd: t.cwd, path: "report.md", localCheck: true });
	const stop = t.events.on("pi-core:task.read-check", (request) => request.reply(false));
	await expect(read()).rejects.toThrow("denied");
	t.events.on("pi-core:task.read-check", (request) => request.reply(true));
	await expect(read()).rejects.toThrow("more than once");
	stop();
	await expect(read()).resolves.toBeUndefined();
});

it("without an answer pi-core's own rule applies; taskWorkbench off refuses", async () => {
	const t = await registered();
	await writeFile(join(t.cwd, "report.md"), "done");
	const ctx = t.ctx;
	await expect(
		authorizeTaskRead(t.events, { readRoots: () => [t.cwd] }, ctx, {
			cwd: t.cwd,
			path: "report.md",
			localCheck: true,
		}),
	).resolves.toBeUndefined();
	await expect(
		authorizeTaskRead(t.events, { readRoots: () => [] }, ctx, {
			cwd: t.cwd,
			path: "report.md",
			localCheck: true,
		}),
	).rejects.toThrow("denied");
	await expect(
		authorizeTaskRead(t.events, { readRoots: () => [t.cwd] }, ctx, {
			cwd: t.cwd,
			path: "report.md",
			localCheck: false,
		}),
	).rejects.toThrow("denied");
	await expect(
		authorizeTaskRead(
			t.events,
			{ readRoots: () => [t.cwd] },
			{ ...ctx, ui: {} },
			{ cwd: t.cwd, path: "report.md", localCheck: true },
		),
	).rejects.toThrow("denied");
});

it("the Vault binding comes from pi-knowledge:read and is none without pi-knowledge", async () => {
	const events = createEventBus();
	expect(await readKnowledgeBinding(events)).toBeNull();
	const stop = events.on("pi-knowledge:read", (request) => {
		expect(request).toMatchObject({ v: 1, kind: "overview" });
		request.reply(
			Promise.resolve({
				state: "bound",
				binding: { vaultId: "v1", revision: 3, label: "Vault", vault: "/v" },
			}),
		);
	});
	expect(await readKnowledgeBinding(events)).toEqual({ vaultId: "v1", revision: 3, vault: "/v" });
	stop();
	events.on("pi-knowledge:read", (request) => request.reply({ state: "unconfigured", binding: null }));
	expect(await readKnowledgeBinding(events)).toBeNull();
});

it("a turn without any task posts no task card (plain Pi print mode prints the last message)", async () => {
	const t = await registered({}, { begin: false });
	await t.handlers.agent_end({ messages: [{ role: "assistant", stopReason: "endTurn" }] }, t.ctx);
	expect(t.pi.sendMessage).not.toHaveBeenCalled();
});

it("listens for evictions on pi-core:host.context-evicted, not on a drone: topic", async () => {
	const t = await registered({}, { begin: false });
	const topics = t.pi.events.on.mock.calls.map(([topic]) => topic);
	expect(topics).toContain("pi-core:host.context-evicted");
	expect(
		topics.filter((topic) => topic.startsWith("drone:context") || topic.startsWith("drone:task")),
	).toEqual([]);
});
