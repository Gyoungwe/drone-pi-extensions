import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { resolveWriteRoots } from "../../src/task-runtime/consent.ts";
import { createTaskWorkbench, LIMITS, registerWorkbench, WORKBENCH_ENTRY } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

const dirs = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const act = (j, action) => j.command({ taskId: j.snapshot().id, revision: j.view().revision, action });
function setup() {
	const entries = [];
	const j = createTaskWorkbench({
		requireAuthorization: true,
		persist: (data) => entries.push({ customType: WORKBENCH_ENTRY, data }),
	});
	j.attach("session-a");
	j.begin("分析数据并交付图表");
	return { j, entries };
}
const plan = (j) =>
	j.plan({
		summary: "使用现有软件生成结果，不安装软件或发布数据。",
		milestones: [{ id: "report", title: "结果文件", acceptance: { kind: "file", path: "report.csv" } }],
	});
async function read(j, id) {
	const event = { toolName: "read", toolCallId: id, input: { path: `${id}.txt` } };
	expect(j.guard(event)).toBeNull();
	await j.observe({ ...event, content: [{ type: "text", text: "fixture data" }] });
}
it("new tasks require one explicit consent before commands and writes, but allow read-only preparation", async () => {
	const { j } = setup();
	await read(j, "prepare");
	expect(j.guard({ toolName: "bash", toolCallId: "cmd", input: { command: "echo x" } })).toMatchObject({
		block: true,
	});
	plan(j);
	act(j, "approve-plan");
	expect(j.authorization()).toBeNull();
	act(j, "authorize-task");
	expect(j.authorization()).toMatchObject({ version: 1, maxCalls: 192, maxAutoResumes: 19 });
	// Read-only preparation happens before task_plan opens the task, so it is not billed to it.
	expect(j.snapshot().budget.calls).toBe(0);
	expect(
		j.guard({ toolName: "write", toolCallId: "w", input: { path: "report.csv", content: "x" } }),
	).toBeNull();
});
it("one consent crosses normal stages without more user actions, preserving total budget", async () => {
	const { j } = setup();
	plan(j);
	act(j, "authorize-task");
	const approvedAt = j.authorization().approvedAt;
	for (let i = 0; i < LIMITS.totalCalls; i++) await read(j, String(i));
	expect(j.snapshot().stage).toBeGreaterThan(2);
	expect(j.snapshot().executionConsent.approvedAt).toBe(approvedAt);
	expect(j.snapshot().budget.calls).toBe(192);
	expect(j.guard({ toolName: "read", input: { path: "more" } })).toMatchObject({ block: true });
	act(j, "authorize-task");
	expect(j.snapshot().budget.calls).toBe(192);
	expect(j.reserveContinuation("tool-loop-stopped")).toBe(false);
});
it("闲聊、追问和纠正不会各自变成一个任务", async () => {
	const { j } = setup();
	// 三轮普通对话：既没有 task_plan，就不该凭空长出任务
	j.begin("那个路径改成 D 盘");
	j.begin("不对，是第二篇");
	j.begin("用只读方式");
	expect(j.view().tasks).toHaveLength(0);
	expect(j.snapshot()).toBeNull();
	// 只读准备照常放行，不计入任何任务
	expect(j.guard({ toolName: "read", toolCallId: "r1", input: { path: "a.txt" } })).toBeNull();
	// 但没有契约就想动命令/写盘，仍然拦住
	expect(j.guard({ toolName: "bash", toolCallId: "c1", input: { command: "echo x" } })).toMatchObject({
		block: true,
	});
	// 真正立契约时才出现第一个任务
	plan(j);
	expect(j.view().tasks).toHaveLength(1);
	// 立契约之后继续对话，也不会再分裂出第二个任务
	j.begin("顺便说一下，标题用中文");
	expect(j.view().tasks).toHaveLength(1);
});
it("task_plan inherits the binding selected during the read-only preflight turn", () => {
	const { j } = setup();
	j.attach("session-a");
	j.begin("准备知识库结果", [], "vault-a:7");
	plan(j);
	expect(j.snapshot().binding).toBe("vault-a:7");
	expect(j.begin("继续", [], "vault-a:7")).toMatchObject({ taskId: j.snapshot().id });
	expect(j.snapshot().reason).toBe("task-authorization-required");
});
it("status spam and fabricated result events cannot buy automatic stages", async () => {
	const { j } = setup();
	plan(j);
	act(j, "authorize-task");
	await j.observe({ toolName: "read", toolCallId: "never-allowed", input: { path: "fake" } });
	for (let i = 0; i < 48; i++)
		expect(j.guard({ toolName: "todo", toolCallId: String(i), input: {} })).toBeNull();
	expect(j.advanceStage()).toBe(false);
	expect(j.guard({ toolName: "todo", input: {} })).toMatchObject({ block: true });
});
it("recovery is bounded and never triggered for aborts, model failures or repeated non-progress", async () => {
	const { j } = setup();
	plan(j);
	act(j, "authorize-task");
	await read(j, "one");
	expect(j.reserveContinuation("interrupted")).toBe(false);
	expect(j.reserveContinuation("model-error")).toBe(false);
	expect(j.reserveContinuation("source-unread")).toBe(true);
	expect(j.reserveContinuation("source-unread")).toBe(false);
	await read(j, "two");
	expect(j.reserveContinuation("source-unread")).toBe(true);
	await read(j, "three");
	expect(j.reserveContinuation("tool-loop-stopped")).toBe(true);
	for (let i = 4; i <= 19; i++) {
		await read(j, `r${i}`);
		expect(j.reserveContinuation("source-unread")).toBe(true);
	}
	await read(j, "last");
	expect(j.reserveContinuation("source-unread")).toBe(false);
	expect(j.snapshot().budget.autoResumes).toBe(19);
});
it("consent does not transfer to another goal, binding or cancelled task", () => {
	const { j, entries } = setup();
	plan(j);
	act(j, "authorize-task");
	const copy = structuredClone(entries);
	copy.at(-1).data.tasks[0].authorizationSummary = "changed scope";
	const changed = createTaskWorkbench();
	changed.attach("session-a", copy);
	expect(changed.authorization()).toBeNull();
	j.begin("继续", [], "changed-binding");
	expect(j.authorization()).toBeNull();
	act(j, "cancel");
	expect(j.authorization()).toBeNull();
	// 换一个目标就是另一份契约：必须重新开任务，旧授权不跟着走。
	j.openTask("另一个项目");
	expect(j.authorization()).toBeNull();
});
it("unknown writes and pending human actions prevent automatic recovery", async () => {
	const { j, entries } = setup();
	plan(j);
	act(j, "authorize-task");
	await read(j, "progress");
	j.guard({ toolName: "write", toolCallId: "uncertain", input: { path: "report.csv", content: "x" } });
	const restored = createTaskWorkbench();
	restored.attach("session-a", entries);
	expect(restored.reserveContinuation("source-unread")).toBe(false);
	expect(restored.authorization(true)).toBeNull();
});
it("write directories must be actual project directories, not missing paths or a filesystem root", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-consent-"));
	dirs.push(dir);
	expect(await resolveWriteRoots(dir, [".", "."])).toHaveLength(1);
	await expect(resolveWriteRoots(dir, ["does-not-exist"])).rejects.toThrow();
	await expect(resolveWriteRoots(dir, [process.platform === "win32" ? "C:/" : "/"])).rejects.toThrow();
});
async function registered({ withPlan = true } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "drone-consent-ui-"));
	dirs.push(dir);
	const events = {},
		commands = {},
		entries = [];
	// 可切换的空闲状态：回合执行中为 false（模型已发出 tool_calls，结果未回）
	const idle = { value: true };
	const pi = {
		knowledge: vi.fn(async () => null),
		on: (name, cb) => {
			events[name] = cb;
		},
		registerCommand: (name, value) => {
			commands[name] = value;
		},
		registerTool: vi.fn(),
		getAllTools: () => [],
		appendEntry: (customType, data) => entries.push({ customType, data }),
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
		events: { on: vi.fn(), emit: vi.fn() },
	};
	// pi-knowledge answers its read topic with the overview; the fixture counts the reads.
	pi.events.emit.mockImplementation((name, request) => {
		if (name === "pi-knowledge:read") request.reply(pi.knowledge());
	});
	const ctx = {
		cwd: dir,
		ui: { select: vi.fn(async () => "同意本次请求"), confirm: vi.fn(async () => true) },
		isIdle: () => idle.value,
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => "session-a",
			getBranch: () => entries,
		},
	};
	const j = registerWorkbench(pi);
	await events.session_start({}, ctx);
	await j.begin("分析数据");
	if (withPlan) await plan(j);
	const approve = () =>
		commands["task-action"].handler(
			Buffer.from(
				JSON.stringify({ taskId: j.snapshot().id, revision: j.view().revision, action: "authorize-task" }),
			).toString("base64url"),
			ctx,
		);
	return { j, pi, ctx, events, commands, approve, idle };
}
const readProgress = async (events, ctx, id) => {
	const input = { path: `${id}.txt` };
	await events.tool_call({ toolName: "read", toolCallId: id, input }, ctx);
	await events.tool_result(
		{ toolName: "read", toolCallId: id, input, result: { content: [{ type: "text", text: "ok" }] } },
		ctx,
	);
};
const hostRuns = (pi) => pi.sendMessage.mock.calls.filter(([, o]) => o?.triggerTurn);
it("授权后停在半路且本回合有进展：agent_end 按同一份授权自动接续，不弹窗、不等用户说继续", async () => {
	const { j, pi, ctx, events, approve } = await registered({ withPlan: true });
	vi.useFakeTimers();
	await approve();
	await vi.runOnlyPendingTimersAsync();
	pi.sendMessage.mockClear();
	// 本回合确实干了活（progressCount 增长），但里程碑仍未验收，模型只说了句话就结束
	await readProgress(events, ctx, "call_p");
	ctx.ui.select.mockClear();
	await events.agent_end({ messages: [{ role: "assistant", stopReason: "endTurn" }] }, ctx);
	await vi.runOnlyPendingTimersAsync();
	expect(ctx.ui.select).not.toHaveBeenCalled();
	expect(hostRuns(pi)).toHaveLength(1);
	expect(hostRuns(pi)[0][0].customType).toBe("pi-core.task-continue");
	expect(j.snapshot()).toMatchObject({ reason: "automatic-handoff", budget: { autoHandoffs: 1 } });
	// 接续后的回合若没有任何新进展就收口：不再接续也不弹窗（不让模型原地打转）
	pi.sendMessage.mockClear();
	await events.agent_end({ messages: [{ role: "assistant", stopReason: "endTurn" }] }, ctx);
	await vi.runOnlyPendingTimersAsync();
	expect(hostRuns(pi)).toHaveLength(0);
	expect(ctx.ui.select).not.toHaveBeenCalled();
});

it("自动接续用完上限后，回合末改为主动弹窗问去留，而不是只刷一张卡", async () => {
	const { j, pi, ctx, events, approve } = await registered({ withPlan: true });
	vi.useFakeTimers();
	await approve();
	await vi.runOnlyPendingTimersAsync();
	for (let i = 0; i < LIMITS.autoHandoffs; i++) {
		await readProgress(events, ctx, `call_${i}`);
		expect(await j.reserveHandoff()).toBe(true);
	}
	expect(j.snapshot().budget.autoHandoffs).toBe(LIMITS.autoHandoffs);
	await readProgress(events, ctx, "call_last");
	pi.sendMessage.mockClear();
	ctx.ui.select.mockClear();
	ctx.ui.select.mockImplementation(async () => "暂不处理");
	await events.agent_end({ messages: [{ role: "assistant", stopReason: "endTurn" }] }, ctx);
	await vi.runOnlyPendingTimersAsync();
	expect(hostRuns(pi)).toHaveLength(0);
	expect(ctx.ui.select).toHaveBeenCalled();
	const [report, choices] = ctx.ui.select.mock.calls[0];
	expect(report).toContain("推进剩余事项");
	expect(choices).toContain("仅核对已有产物");
});

it("未授权的任务不会在回合结束时被打断", async () => {
	const { ctx, events } = await registered({ withPlan: true });
	vi.useFakeTimers();
	await events.tool_call({ toolName: "read", toolCallId: "call_n", input: { path: "n.txt" } }, ctx);
	await events.tool_result(
		{ toolName: "read", toolCallId: "call_n", result: { content: [{ type: "text", text: "ok" }] } },
		ctx,
	);
	ctx.ui.select.mockClear();
	await events.agent_end({ messages: [{ role: "assistant", stopReason: "endTurn" }] }, ctx);
	await vi.runOnlyPendingTimersAsync();
	expect(ctx.ui.select).not.toHaveBeenCalled();
});

it("回合以错误结束时不弹窗（错误自有反馈路径，不该再要用户决策）", async () => {
	const { ctx, events, approve } = await registered({ withPlan: true });
	vi.useFakeTimers();
	await approve();
	await vi.runOnlyPendingTimersAsync();
	await events.tool_call({ toolName: "read", toolCallId: "call_e", input: { path: "e.txt" } }, ctx);
	await events.tool_result(
		{ toolName: "read", toolCallId: "call_e", result: { content: [{ type: "text", text: "ok" }] } },
		ctx,
	);
	ctx.ui.select.mockClear();
	await events.agent_end({ messages: [{ role: "assistant", stopReason: "error" }] }, ctx);
	await vi.runOnlyPendingTimersAsync();
	expect(ctx.ui.select).not.toHaveBeenCalled();
});
it("one card approval starts one hidden host continuation, not a forged user reply", async () => {
	const { j, pi, approve } = await registered();
	vi.useFakeTimers();
	const id = j.snapshot().id;
	await approve();
	await vi.runOnlyPendingTimersAsync();
	const runs = pi.sendMessage.mock.calls.filter(([, o]) => o?.triggerTurn);
	expect(runs).toHaveLength(1);
	expect(runs[0][0]).toMatchObject({ customType: "pi-core.task-continue", display: false });
	expect(pi.sendUserMessage).not.toHaveBeenCalled();
	expect(j.snapshot().id).toBe(id);
	expect(j.isAutoContinuation({ ...runs[0][0], role: "custom" })).toBe(true);
	expect(
		j.isAutoContinuation({ ...runs[0][0], role: "custom", details: { taskId: id, nonce: "forged" } }),
	).toBe(false);
});
it("no status card is injected between tool_calls and their results (400 invalid_request regression)", async () => {
	const { pi, ctx, events, approve, idle } = await registered();
	vi.useFakeTimers();
	await approve();
	await vi.runOnlyPendingTimersAsync();
	pi.sendMessage.mockClear();
	// 回合执行中：模型已发出 tool_calls，tool 结果尚未写回
	idle.value = false;
	// tool_call 钩子内触发阶段推进 → onCheckpoint → send()
	await events.tool_call({ toolName: "read", toolCallId: "call_a", input: { path: "a.txt" } }, ctx);
	await events.tool_result(
		{
			toolName: "read",
			toolCallId: "call_a",
			content: [{ type: "text", text: "fixture" }],
		},
		ctx,
	);
	// 关键断言：执行窗口内一条 custom 消息都不能注入，否则 assistant(tool_calls)
	// 与 tool 结果被拆开，DeepSeek/OpenAI 兼容端点返回 400。
	expect(pi.sendMessage).not.toHaveBeenCalled();
});
it("a status card held during the turn is still delivered at agent_end", async () => {
	const { pi, ctx, events, approve, idle } = await registered();
	vi.useFakeTimers();
	await approve();
	await vi.runOnlyPendingTimersAsync();
	pi.sendMessage.mockClear();
	idle.value = false;
	// 执行窗口内触发阶段推进：卡片被挂起，不得注入
	await events.tool_call({ toolName: "read", toolCallId: "call_h", input: { path: "h.txt" } }, ctx);
	await events.tool_result(
		{
			toolName: "read",
			toolCallId: "call_h",
			content: [{ type: "text", text: "fixture" }],
		},
		ctx,
	);
	expect(pi.sendMessage).not.toHaveBeenCalled();
	// 回合结束：挂起的卡片必须补发，内容不丢
	idle.value = true;
	await events.agent_end({ messages: [{ role: "assistant", stopReason: "endTurn" }] }, ctx);
	const cards = pi.sendMessage.mock.calls.filter(([m]) => m?.customType === "pi-core.task-status");
	expect(cards.length).toBeGreaterThan(0);
});
it.each(["input", "session_shutdown", "abort"])(
	"%s cancels queued automatic continuation",
	async (action) => {
		const { pi, ctx, events, approve } = await registered();
		vi.useFakeTimers();
		await approve();
		if (action === "input") await events.input({ text: "改为另一个任务" }, ctx);
		else if (action === "abort")
			await events.agent_end({ messages: [{ role: "assistant", stopReason: "aborted" }] }, ctx);
		else events.session_shutdown();
		await vi.runOnlyPendingTimersAsync();
		expect(pi.sendMessage.mock.calls.filter(([, o]) => o?.triggerTurn)).toHaveLength(0);
	},
);

it("the single authorization proposal is available after bounded preflight, without granting effects", async () => {
	const { j } = setup();
	for (let i = 0; i < LIMITS.stageCalls; i++) await read(j, `pre-${i}`);
	expect(j.guard({ toolName: "task_plan", toolCallId: "plan", input: {} })).toBeNull();
	plan(j);
	expect(j.guard({ toolName: "write", toolCallId: "w", input: { path: "x", content: "x" } })).toMatchObject({
		block: true,
	});
	act(j, "authorize-task");
	// Preflight ran before the task existed, so the authorized task starts on a clean budget
	// rather than inheriting the cost of preparation.
	expect(j.snapshot().budget.calls).toBe(0);
	await read(j, "execution");
});
it("readback can verify a user-approved data directory outside the session cwd, but still checks read policy", async () => {
	const project = await mkdtemp(join(tmpdir(), "consent-project-"));
	const data = await mkdtemp(join(tmpdir(), "consent-data-"));
	dirs.push(project, data);
	const root = await realpath(data),
		output = join(root, "report.csv");
	await writeFile(output, "value\n1");
	const handlers = {},
		entries = [];
	let readChecks = 0;
	const pi = {
		on: (name, cb) => {
			handlers[name] = cb;
		},
		registerTool: vi.fn(),
		getAllTools: () => [],
		registerCommand: vi.fn(),
		sendMessage: vi.fn(),
		appendEntry: (customType, value) => entries.push({ customType, data: value }),
		events: {
			on() {},
			emit(name, request) {
				if (name === "pi-core:task.read-check") {
					readChecks++;
					request.reply(true);
				}
			},
		},
	};
	const ctx = {
		cwd: project,
		sessionManager: { getSessionFile: () => undefined, getSessionId: () => "s", getBranch: () => entries },
	};
	const j = registerWorkbench(pi);
	await handlers.session_start({}, ctx);
	await j.begin("分析指定数据目录");
	await j.plan({
		summary: "只在已选数据目录写入报告",
		writeRoots: [root],
		milestones: [{ id: "report", title: "报告", acceptance: { kind: "file", path: output } }],
	});
	await act(j, "authorize-task");
	await j.reconcile(project);
	expect(readChecks).toBeGreaterThan(0);
	expect(j.snapshot().milestones[0].state).toBe("completed");
	expect(j.snapshot().milestones[0].evidence.kind).toBe("file-observed");
	pi.events.emit = (name, request) => {
		if (name === "pi-core:task.read-check") request.reply(false);
	};
	await j.reconcile(project);
	expect(j.snapshot().milestones[0].state).not.toBe("completed");
});

it("a late preparation failure cannot reopen a task cancelled during the async handoff", async () => {
	const { j, pi, ctx, commands, approve } = await registered();
	vi.useFakeTimers();
	let rejectBinding;
	// Authorization checks the binding before and after the user answer; the third read is the handoff under test.
	pi.knowledge
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce(null)
		.mockImplementationOnce(
			() =>
				new Promise((_resolve, reject) => {
					rejectBinding = reject;
				}),
		);
	await approve();
	vi.advanceTimersByTime(0);
	// The handoff first asks the adapter whether the session is idle (a host port may be async).
	for (let i = 0; i < 3; i++) await Promise.resolve();
	expect(pi.knowledge).toHaveBeenCalledTimes(3);
	await commands["task-action"].handler(
		Buffer.from(
			JSON.stringify({ taskId: j.snapshot().id, revision: j.view().revision, action: "cancel" }),
		).toString("base64url"),
		ctx,
	);
	rejectBinding(new Error("late fixture failure"));
	await Promise.resolve();
	await Promise.resolve();
	expect(j.snapshot().state).toBe("cancelled");
	expect(j.snapshot().reason).toBe("user-cancelled");
	expect(pi.sendMessage.mock.calls.filter(([, o]) => o?.triggerTurn)).toHaveLength(0);
});

it.each([true, false])("task_plan opens ask_user immediately; approved=%s", async (approved) => {
	const { j, pi, ctx } = await registered({ withPlan: false });
	ctx.ui.confirm.mockResolvedValue(approved);
	const tool = pi.registerTool.mock.calls.map(([tool]) => tool).find((tool) => tool.name === "task_plan");
	expect(tool.parameters.required).toEqual(expect.arrayContaining(["goal", "summary", "milestones"]));
	const result = await tool.execute(
		"plan",
		{
			goal: "Create report",
			summary: "Create report",
			milestones: [{ id: "report", title: "Report", acceptance: { kind: "file", path: "report.csv" } }],
		},
		undefined,
		undefined,
		ctx,
	);
	expect(ctx.ui.confirm).toHaveBeenCalledOnce();
	expect(JSON.parse(result.content[0].text).authorized).toBe(approved);
	expect(!!j.authorization()).toBe(approved);
	expect(pi.sendUserMessage).not.toHaveBeenCalled();
});
it.each([false, true])(
	"a second production task_plan opens a new task; old stage exhausted=%s",
	async (exhausted) => {
		const { j, pi, ctx, events } = await registered({ withPlan: false });
		let prompts = 0;
		ctx.ui.confirm.mockImplementation(async () => ++prompts === 1);
		const tool = pi.registerTool.mock.calls.map(([tool]) => tool).find((tool) => tool.name === "task_plan");
		const input = (goal) => ({
			goal,
			summary: goal,
			milestones: [{ id: "report", title: "Report", acceptance: { kind: "file", path: `${goal}.csv` } }],
		});
		await tool.execute("plan-a", input("First report"), undefined, undefined, ctx);
		const first = j.view().tasks[0];
		if (exhausted)
			for (let i = 0; i < LIMITS.stageCalls; i++)
				expect(
					await events.tool_call({ toolName: "todo", toolCallId: `status-${i}`, input: {} }, ctx),
				).toBeUndefined();
		const previous = j.snapshot();
		expect(
			await events.tool_call(
				{ toolName: "task_plan", toolCallId: "plan-b", input: input("Second report") },
				ctx,
			),
		).toBeUndefined();
		await tool.execute("plan-b", input("Second report"), undefined, undefined, ctx);
		const tasks = j.view().tasks;
		expect(tasks).toHaveLength(2);
		expect(tasks.find((task) => task.id === first.id)).toMatchObject({
			goal: "First report",
			state: "partial",
		});
		expect(j.snapshot()).toMatchObject({ goal: "Second report", state: "waiting_user" });
		expect(j.authorization()).toBeNull();
		expect(tasks[0].milestones).toEqual(previous.milestones);
		expect(tasks[0].budget).toEqual(previous.budget);
		expect(tasks[0].executionConsent).toEqual(previous.executionConsent);
		await j.command({ taskId: first.id, revision: j.view().revision, action: "select" });
		expect(j.snapshot().id).toBe(first.id);
		expect(prompts).toBe(2);
	},
);
it("an invalid second plan keeps the existing task and checkpoint unchanged", () => {
	const { j } = setup();
	plan(j);
	const before = j.view();
	expect(() => j.plan({ goal: "Another report", milestones: [] })).toThrow("Plan needs");
	expect(j.view()).toEqual(before);
});
it("task_wait authorization opens ask_user rather than leaving an inert authorization card", async () => {
	const { j, pi, ctx } = await registered();
	ctx.ui.confirm.mockResolvedValue(false);
	const tool = pi.registerTool.mock.calls.map(([tool]) => tool).find((tool) => tool.name === "task_wait");
	await tool.execute(
		"wait",
		{ kind: "authorization", title: "A bounded action", reason: "Needs explicit user consent" },
		undefined,
		undefined,
		ctx,
	);
	expect(ctx.ui.confirm).toHaveBeenCalledOnce();
	expect(j.snapshot().actions[0].state).toBe("pending");
	expect(j.authorization()).toBeFalsy();
});

it.each(["ask-authorization", "acknowledge"])(
	"legacy %s entry also continues after native confirmation",
	async (action) => {
		const { j, pi, ctx, commands, approve } = await registered();
		vi.useFakeTimers();
		await approve();
		await vi.runOnlyPendingTimersAsync();
		pi.sendMessage.mockClear();
		ctx.ui.confirm.mockClear();
		const pending = await j.wait({ kind: "authorization", title: "新增范围确认", reason: "只确认这一项" });
		const input = { taskId: j.snapshot().id, revision: j.view().revision, action, actionId: pending.id };
		await commands["task-action"].handler(Buffer.from(JSON.stringify(input)).toString("base64url"), ctx);
		await vi.runOnlyPendingTimersAsync();
		expect(ctx.ui.confirm).toHaveBeenCalledOnce();
		expect(j.snapshot().actions.find((a) => a.id === pending.id).state).toBe("acknowledged");
		expect(pi.sendMessage.mock.calls.filter(([, options]) => options?.triggerTurn)).toHaveLength(1);
	},
);

it("reconcile survives a concurrent state change (revision bump) while it awaits file checks", async () => {
	const { j } = setup();
	const dir = await mkdtemp(join(tmpdir(), "drone-reconcile-"));
	dirs.push(dir);
	await writeFile(join(dir, "report.csv"), "a,b\n1,2\n");
	plan(j);
	act(j, "authorize-task");
	const before = j.view().revision;
	const pending = j.reconcile(dir);
	// 对账等待文件检查期间，并行调用修改任务状态（抬高 book.revision）
	act(j, "approve-plan");
	expect(j.view().revision).toBeGreaterThan(before);
	await expect(pending).resolves.toBeTruthy();
});
