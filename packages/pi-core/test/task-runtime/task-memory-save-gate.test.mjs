import { expect } from "vitest";
import { makeMemorySaveTool } from "../../src/memory/tool.ts";
import { branded, memoryHost } from "../memory-helpers.mjs";
import { createTaskWorkbench } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

/** Runs a tool the way Pi does: the task guard first, the tool only when nothing blocks it. */
async function guarded(j, h, name, input, id) {
	const blocked = j.guard({ toolName: name, toolCallId: id, input });
	if (blocked) return { blocked };
	return { result: await h.call(name, input) };
}

async function setup(withTask) {
	const h = await memoryHost();
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	h.answer(branded("bot:main"));
	const j = createTaskWorkbench({ requireAuthorization: true, persist: () => undefined });
	j.attach("session-a");
	if (withTask) {
		j.begin("整理数据并交付报告");
		j.plan({
			summary: "使用现有文件生成报告。",
			milestones: [{ id: "report", title: "报告", acceptance: { kind: "file", path: "report.md" } }],
		});
	}
	return { h, j };
}

it.each([
	["no task yet", false],
	["a plan waiting for approval", true],
])(
	"before approval (%s) memory_save saves, reads and forgets while write and edit stay blocked",
	async (_label, withTask) => {
		const { h, j } = await setup(withTask);
		const note = { type: "feedback", name: "Prefers tables", body: "Use tables for results." };
		const saved = await guarded(j, h, "memory_save", note, "m1");
		expect(saved.blocked).toBeUndefined();
		expect(saved.result.details).toMatchObject({ action: "save", layer: "project" });
		const { file } = saved.result.details;
		const read = await guarded(j, h, "memory_save", { action: "read", file }, "m2");
		expect(read.blocked).toBeUndefined();
		expect(read.result.details.entry).toMatchObject({
			name: "Prefers tables",
			body: "Use tables for results.",
		});
		const forgot = await guarded(j, h, "memory_save", { action: "forget", file }, "m3");
		expect(forgot.blocked).toBeUndefined();
		expect(h.changes.map((change) => change.action)).toEqual(["save", "forget"]);
		expect(
			j.guard({ toolName: "write", toolCallId: "w", input: { path: "report.md", content: "x" } }),
		).toMatchObject({
			block: true,
		});
		expect(
			j.guard({ toolName: "edit", toolCallId: "e", input: { path: "report.md", edits: [] } }),
		).toMatchObject({ block: true });
	},
);
