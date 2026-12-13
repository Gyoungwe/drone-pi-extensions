import { describe, expect, it, vi } from "vitest";
import piCoreReadOnly from "../src/index.readonly.ts";
import { makeMemorySaveTool } from "../src/memory/tool.ts";
import { makeTodoTool, normalizeTodos } from "../src/tools/todo.ts";
import { formatTodoList } from "../src/workbench.ts";
import { memoryHost } from "./memory-helpers.mjs";

async function host() {
	const h = await memoryHost();
	h.pi.registerTool(makeTodoTool(h.pi));
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	piCoreReadOnly(h.pi);
	return h;
}

describe("todo", () => {
	it("keeps one in_progress, drops empty items and caps the list", () => {
		expect(
			normalizeTodos([
				{ content: "a", status: "in_progress" },
				{ content: "  ", status: "pending" },
				{ content: "b", status: "in_progress" },
			]),
		).toEqual([
			{ content: "a", status: "in_progress" },
			{ content: "b", status: "pending" },
		]);
		const many = Array.from({ length: 60 }, (_, i) => ({ content: `t${i}`, status: "pending" }));
		expect(normalizeTodos(many)).toHaveLength(50);
		expect(formatTodoList([{ content: "a", status: "completed" }])).toBe("1. [completed] a");
	});

	it("replaces the Workbench task list (the former workbench_plan/workbench_todo) and workbench_status reads it", async () => {
		const h = await host();
		const result = await h.call("todo", { todos: [{ content: "Read data", status: "in_progress" }] });
		expect(result.details).toEqual({ v: 1, todos: [{ content: "Read data", status: "in_progress" }] });
		await h.call("todo", { todos: [{ content: "Read data", status: "completed" }] });
		const status = await h.call("workbench_status", {});
		expect(status.details).toMatchObject({
			v: 1,
			todos: [{ content: "Read data", status: "completed" }],
			memory: [],
		});
		expect(h.entries.filter((entry) => entry.customType === "pi-core.workbench")).toHaveLength(2);
	});
});

describe("memory_save target workbench (the former workbench_memory_save)", () => {
	it("adds a session note next to the task list without touching long-term memory", async () => {
		const h = await host();
		await h.call("todo", { todos: [{ content: "Plan", status: "pending" }] });
		const saved = await h.call("memory_save", { target: "workbench", name: "Batch", body: "Use batch B2" });
		expect(saved.details).toMatchObject({
			v: 1,
			target: "workbench",
			memory: { title: "Batch", body: "Use batch B2" },
		});
		const status = await h.call("workbench_status", {});
		expect(status.details.todos).toHaveLength(1);
		expect(status.details.memory.map((note) => note.title)).toEqual(["Batch"]);
		expect(h.changes).toEqual([]);
		await expect(
			h.call("memory_save", { target: "workbench", action: "forget", file: "x.md" }),
		).rejects.toThrow("only supports");
	});
});

describe("ask_user through ctx.ui", () => {
	it("asks single, multi and text questions and marks the recommendation", async () => {
		const h = await host();
		const select = vi
			.fn()
			.mockResolvedValueOnce("GB/T 7714 (recommended)")
			.mockResolvedValueOnce("CSV")
			.mockResolvedValueOnce("Done");
		const input = vi.fn().mockResolvedValue("Lab A");
		const ctx = { ...h.ctx, hasUI: true, ui: { select, input } };
		const result = await h.call(
			"ask_user",
			{
				questions: [
					{
						id: "style",
						prompt: "Citation style?",
						options: [
							{ value: "gbt", label: "GB/T 7714" },
							{ value: "apa", label: "APA" },
						],
						recommended: "gbt",
					},
					{
						id: "formats",
						prompt: "Formats?",
						type: "multi",
						options: [
							{ value: "csv", label: "CSV" },
							{ value: "xlsx", label: "Excel" },
						],
					},
					{ id: "lab", prompt: "Which lab?", type: "text" },
				],
			},
			ctx,
		);
		expect(select.mock.calls[0][1]).toEqual(["GB/T 7714 (recommended)", "APA"]);
		expect(result.details).toMatchObject({
			v: 1,
			cancelled: false,
			mode: "submit",
			answers: {
				style: { values: ["gbt"], labels: ["GB/T 7714"], indices: [1] },
				formats: { values: ["csv"], labels: ["CSV"], indices: [1] },
				lab: { values: ["Lab A"], labels: ["Lab A"], indices: [], customText: "Lab A" },
			},
		});
	});

	it("dismissing a question cancels; without a UI nothing is asked", async () => {
		const h = await host();
		const params = { questions: [{ id: "q", prompt: "?", options: [{ value: "a" }] }] };
		const dismissed = await h.call("ask_user", params, { ...h.ctx, ui: { select: async () => undefined } });
		expect(dismissed.details).toMatchObject({ cancelled: true });
		const headless = await h.call("ask_user", params, { ...h.ctx, hasUI: false });
		expect(headless.details).toMatchObject({ cancelled: true, reason: "no-ui" });
	});

	it("keeps the definition small (about 500-600 tokens)", async () => {
		const h = await host();
		const tool = h.tools.get("ask_user");
		const chars = JSON.stringify({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		}).length;
		expect(chars / 4).toBeLessThan(650);
	});
});

describe("ask_user menu controls", () => {
	it("an option labelled like a menu control is an answer, or refused where the control is offered", async () => {
		const h = await host();
		const options = [
			{ value: "done", label: "Done" },
			{ value: "other", label: "Other…" },
			{ value: "later", label: "Not yet" },
		];
		for (const label of ["Done", "Other…"]) {
			const ui = { select: vi.fn().mockResolvedValue(label), input: vi.fn() };
			const single = await h.call(
				"ask_user",
				{ questions: [{ id: "q", prompt: "Finished?", options }] },
				{ ...h.ctx, ui },
			);
			expect(single.details.answers.q).toEqual({
				values: [label === "Done" ? "done" : "other"],
				labels: [label],
				indices: [label === "Done" ? 1 : 2],
			});
			expect(ui.input).not.toHaveBeenCalled();
		}
		const ui = { select: vi.fn(), input: vi.fn() };
		await expect(
			h.call("ask_user", { questions: [{ id: "q", prompt: "?", type: "multi", options }] }, { ...h.ctx, ui }),
		).rejects.toThrow("reserved");
		await expect(
			h.call(
				"ask_user",
				{ questions: [{ id: "q", prompt: "?", options, allowOther: true }] },
				{ ...h.ctx, ui },
			),
		).rejects.toThrow("reserved");
		expect(ui.select).not.toHaveBeenCalled();
	});
});

describe("memory bulk block in the system prompt", () => {
	it("the read-only entry adds the project and global durable memory in trusted projects only", async () => {
		const h = await host();
		await h.call("memory_save", { type: "feedback", name: "Tables", body: "Prefer tables" });
		await h.call("memory_save", { type: "user", name: "Role", body: "PI", layer: "global" });
		const [handler] = h.handlers.get("before_agent_start");
		const sections = {};
		const out = await handler({ systemPrompt: "base", systemPromptOptions: { sections } }, h.ctx);
		expect(out).toBeUndefined();
		expect(sections["pi-core"]).toContain("Project memory");
		expect(sections["pi-core"]).toContain("Tables");
		expect(sections["pi-core"]).toContain("feedback_tables.md");
		expect(sections["pi-core"]).toContain("Prefer tables");
		expect(sections["pi-core"]).toContain("Global memory");
		expect(sections["pi-core"]).toContain("Role");
		expect(sections["pi-core"]).toContain("user_role.md");
		expect(sections["pi-core"]).toContain("PI");
		const untrustedSections = {};
		expect(
			await handler(
				{ systemPrompt: "base", systemPromptOptions: { sections: untrustedSections } },
				{ ...h.ctx, isProjectTrusted: () => false },
			),
		).toBeUndefined();
		expect(untrustedSections["pi-core"]).toBeUndefined();
	});
});
