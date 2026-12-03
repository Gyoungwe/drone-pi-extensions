import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { registerWorkbench } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

// Pi 1.7 semantics: idle custom messages with triggerTurn start a run that fires
// before_agent_start without a prompt, and a user message sent while a run starts is
// dropped unless it carries deliverAs.
const dirs = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function registered() {
	const dir = await mkdtemp(join(tmpdir(), "drone-pi17-run-"));
	dirs.push(dir);
	const events = {};
	const commands = {};
	const entries = [];
	const pi = {
		drone: { readKnowledgeBinding: vi.fn(async () => null) },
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
	const ctx = {
		cwd: dir,
		ui: { select: vi.fn(async () => "同意本次请求"), confirm: vi.fn(async () => true) },
		isIdle: () => true,
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => "session-a",
			getBranch: () => entries,
		},
	};
	const journal = registerWorkbench(pi);
	await events.session_start({}, ctx);
	return { journal, pi, ctx, events, commands };
}

const PLAN = {
	summary: "使用现有软件生成结果，不安装软件或发布数据。",
	milestones: [{ id: "report", title: "结果文件", acceptance: { kind: "file", path: "report.csv" } }],
};
const customStart = (systemPrompt) => ({
	type: "before_agent_start",
	messageType: "custom",
	message: { role: "custom", customType: "other-extension", content: "wake", display: false },
	systemPrompt,
});

it("a custom-message run keeps the task and its turn state, but still adds the task context", async () => {
	const { journal, events, ctx } = await registered();
	await journal.begin("分析数据并交付图表");
	await journal.plan(PLAN);
	const task = journal.snapshot();
	const result = await events.before_agent_start(customStart("base prompt"), ctx);
	expect(result.systemPrompt.startsWith("base prompt")).toBe(true);
	expect(result.message.customType).toBe("pi-core.task-context");
	expect(journal.snapshot()).toEqual(task);
});

it("resuming a task queues 继续 as a follow-up so a starting run cannot drop it", async () => {
	const { journal, pi, ctx, commands } = await registered();
	await journal.begin("分析数据并交付图表");
	await journal.plan(PLAN);
	const act = (action) =>
		commands["task-action"].handler(
			Buffer.from(
				JSON.stringify({ taskId: journal.snapshot().id, revision: journal.view().revision, action }),
			).toString("base64url"),
			ctx,
		);
	await act("authorize-task");
	await act("resume");
	expect(pi.sendUserMessage).toHaveBeenCalledWith("继续", {
		expandPromptTemplates: true,
		deliverAs: "followUp",
	});
});
