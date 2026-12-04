import { describe, expect, it, vi } from "vitest";
import piCoreReadOnly from "../src/index.readonly.ts";
import piCore from "../src/index.ts";
import { ASK_RESPONSE_BRAND, ASK_TOPIC, TODO_REMINDER_CUSTOM_TYPE } from "../src/lib.ts";
import { STATUS_PHASES } from "../src/tools/status.ts";
import { WORKBENCH_ENTRY } from "../src/workbench.ts";
import { memoryHost } from "./memory-helpers.mjs";

async function readOnlyHost() {
	const h = await memoryHost();
	piCoreReadOnly(h.pi);
	return h;
}

describe("ask_user: pi-core:ask/v1 host claim & async reply", () => {
	it("first synchronous claim wins, async reply resolves structured answers, and second claim returns false", async () => {
		const h = await readOnlyHost();
		const claimResults = [];
		let captured = null;
		h.events.on(ASK_TOPIC, (req) => {
			captured = req;
			claimResults.push(req.claim());
			queueMicrotask(() => {
				expect(
					req.reply({
						[ASK_RESPONSE_BRAND]: true,
						v: 1,
						kind: "answer",
						mode: "elaborate",
						answers: {
							method: {
								values: ["deseq2"],
								note: "Batch effect present",
								optionNotes: { deseq2: "Default pipeline" },
							},
						},
					}),
				).toBe(true);
				// Duplicate reply is ignored
				expect(req.reply({ kind: "cancel" })).toBe(false);
			});
		});
		h.events.on(ASK_TOPIC, (req) => {
			claimResults.push(req.claim());
		});
		const res = await h.call(
			"ask_user",
			{
				title: "Differential expression",
				kind: "clarification",
				questions: [
					{
						id: "method",
						label: "Method",
						prompt: "Which method?",
						options: [
							{ value: "deseq2", label: "DESeq2", description: "Negative binomial" },
							{ value: "edger", label: "edgeR" },
						],
						recommendation: { value: "deseq2", reason: "Matches count matrix", confidence: "high" },
					},
				],
			},
			{ ...h.ctx, hasUI: false },
		);
		expect(claimResults).toEqual([true, false]);
		expect(Object.isFrozen(captured)).toBe(true);
		expect(res.details).toMatchObject({
			v: 1,
			title: "Differential expression",
			cancelled: false,
			mode: "elaborate",
			answers: {
				method: {
					values: ["deseq2"],
					labels: ["DESeq2"],
					indices: [1],
					note: "Batch effect present",
					optionNotes: { deseq2: "Default pipeline" },
					recommendation: { value: "deseq2", reason: "Matches count matrix", confidence: "high" },
				},
			},
		});
		expect(res.content[0].text).toContain("Method: DESeq2");
		expect(res.content[0].text).toContain("elaborate");
	});
});

describe("ask_user: pi-core:ask/v1 abort & validation", () => {
	it("aborts cleanly when signal fires while waiting on host reply", async () => {
		const h = await readOnlyHost();
		h.events.on(ASK_TOPIC, (req) => {
			req.claim();
		});
		const controller = new AbortController();
		const tool = h.tools.get("ask_user");
		const pending = tool.execute(
			"call-1",
			{ questions: [{ id: "q", prompt: "Continue?", options: [{ value: "yes" }] }] },
			controller.signal,
			undefined,
			h.ctx,
		);
		controller.abort();
		const res = await pending;
		expect(res.details).toMatchObject({ v: 1, cancelled: true, reason: "aborted", answers: {} });
	});

	it("rejects invalid host answers (unknown option, disallowed customText, multi on single)", async () => {
		const h = await readOnlyHost();
		const runWithReply = async (question, reply) => {
			const off = h.events.on(ASK_TOPIC, (req) => {
				if (req.claim()) queueMicrotask(() => req.reply(reply));
			});
			try {
				return await h.call("ask_user", { questions: [question] }, h.ctx);
			} finally {
				off();
			}
		};
		const baseQ = {
			id: "q1",
			prompt: "Pick one",
			type: "single",
			allowCustomText: false,
			options: [{ value: "a" }, { value: "b" }],
		};
		await expect(
			runWithReply(baseQ, { kind: "answer", answers: { q1: { values: ["nope"] } } }),
		).rejects.toThrow("Unknown option");
		await expect(
			runWithReply(baseQ, { kind: "answer", answers: { q1: { customText: "free" } } }),
		).rejects.toThrow("does not accept custom text");
		await expect(
			runWithReply(baseQ, { kind: "answer", answers: { q1: { values: ["a", "b"] } } }),
		).rejects.toThrow("accepts one option");
		await expect(
			runWithReply(
				{
					id: "p1",
					prompt: "Pick preview",
					type: "preview",
					options: [
						{ value: "a", preview: "A" },
						{ value: "b", preview: "B" },
					],
				},
				{ kind: "answer", answers: { p1: { values: ["a", "b"] } } },
			),
		).rejects.toThrow("accepts one option");
	});
});

describe("ask_user: pre-aborted signal", () => {
	it("returns aborted immediately on pre-aborted signal without emitting ask/v1 or opening UI", async () => {
		const h = await readOnlyHost();
		const hostSeen = vi.fn();
		const select = vi.fn();
		h.events.on(ASK_TOPIC, hostSeen);
		const controller = new AbortController();
		controller.abort();
		const res = await h.tools
			.get("ask_user")
			.execute(
				"call-pre-abort",
				{ questions: [{ id: "q", prompt: "Continue?", options: [{ value: "yes" }] }] },
				controller.signal,
				undefined,
				{ ...h.ctx, hasUI: true, ui: { select } },
			);
		expect(res.details).toMatchObject({ v: 1, cancelled: true, reason: "aborted", answers: {} });
		expect(hostSeen).not.toHaveBeenCalled();
		expect(select).not.toHaveBeenCalled();
	});
});

describe("ask_user: preview & recommendation validation", () => {
	it("validates preview options and recommendation target", async () => {
		const h = await readOnlyHost();
		await expect(
			h.call("ask_user", {
				questions: [{ id: "p", prompt: "Layout?", type: "preview", options: [{ value: "a" }] }],
			}),
		).rejects.toThrow("preview text");
		await expect(
			h.call("ask_user", {
				questions: [
					{
						id: "r",
						prompt: "Pick?",
						options: [{ value: "a" }],
						recommendation: { value: "missing", reason: "because" },
					},
				],
			}),
		).rejects.toThrow("available option");
	});
});

describe("ask_user: TUI custom fallback and dialog fallback", () => {
	it("uses ctx.ui.custom in tui mode for multi-question interaction", async () => {
		const h = await readOnlyHost();
		const ui = {
			select: vi.fn(),
			input: vi.fn(),
			custom: vi.fn(async (factory) => {
				let resolved;
				const comp = factory({ requestRender: () => undefined }, {}, {}, (value) => {
					resolved = value;
				});
				expect(comp.render(80).join("\n")).toContain("Choose format");
				// Move down to second option ("xlsx"), hit Enter -> advances to Q2
				comp.handleInput("\x1b[B");
				comp.handleInput("\r");
				// Q2 is text: type "Lab B" and hit Enter -> submits
				comp.handleInput("Lab B");
				comp.handleInput("\r");
				return resolved;
			}),
		};
		const res = await h.call(
			"ask_user",
			{
				title: "Export",
				questions: [
					{
						id: "fmt",
						prompt: "Choose format",
						options: [
							{ value: "csv", label: "CSV" },
							{ value: "xlsx", label: "Excel" },
						],
					},
					{ id: "lab", prompt: "Lab name", type: "text" },
				],
			},
			{ ...h.ctx, mode: "tui", hasUI: true, ui },
		);
		expect(ui.custom).toHaveBeenCalledTimes(1);
		expect(ui.select).not.toHaveBeenCalled();
		expect(res.details).toMatchObject({
			v: 1,
			cancelled: false,
			answers: {
				fmt: { values: ["xlsx"], labels: ["Excel"], indices: [2] },
				lab: { values: ["Lab B"], labels: ["Lab B"], customText: "Lab B" },
			},
		});
	});

	it("returns cancelled when user presses Escape in tui custom; falls back to select if custom is a no-op stub", async () => {
		const h = await readOnlyHost();
		const cancelUi = {
			select: vi.fn(),
			custom: vi.fn(async (factory) => {
				let resolved;
				const comp = factory({}, {}, {}, (value) => {
					resolved = value;
				});
				comp.handleInput("\x1b");
				return resolved;
			}),
		};
		const cancelled = await h.call(
			"ask_user",
			{ questions: [{ id: "q", prompt: "?", options: [{ value: "a" }] }] },
			{ ...h.ctx, mode: "tui", hasUI: true, ui: cancelUi },
		);
		expect(cancelled.details).toMatchObject({ cancelled: true });
		expect(cancelUi.select).not.toHaveBeenCalled();

		const stubUi = {
			custom: vi.fn(async () => undefined),
			select: vi.fn(async () => "Alpha"),
		};
		const fallback = await h.call(
			"ask_user",
			{ questions: [{ id: "q", prompt: "?", options: [{ value: "a", label: "Alpha" }] }] },
			{ ...h.ctx, mode: "tui", hasUI: true, ui: stubUi },
		);
		expect(stubUi.select).toHaveBeenCalledTimes(1);
		expect(fallback.details.answers.q).toMatchObject({ values: ["a"], labels: ["Alpha"] });
	});
});

describe("set_status", () => {
	it("supports all 11 phases, returns uiOnly details, and calls ctx.ui.setStatus when available", async () => {
		const h = await readOnlyHost();
		expect(STATUS_PHASES).toHaveLength(11);
		const setStatus = vi.fn();
		const res = await h.call(
			"set_status",
			{
				text: "  Scanning   references  ",
				kind: "update",
				phase: "literature-search",
				detail: "Checking DOI matches",
				next: "Summarize findings",
			},
			{ ...h.ctx, hasUI: true, ui: { setStatus } },
		);
		expect(setStatus).toHaveBeenCalledWith("pi-core", "Scanning references");
		expect(res.details).toEqual({
			v: 1,
			status: "Scanning references",
			phase: "literature-search",
			uiOnly: true,
			kind: "update",
			detail: "Checking DOI matches",
			next: "Summarize findings",
		});

		const headless = await h.call("set_status", { text: "Done" }, { ...h.ctx, hasUI: false, ui: {} });
		expect(headless.details).toEqual({ v: 1, status: "Done", phase: "other", uiOnly: true });
	});
});

describe("todo-reminder", () => {
	it("injects a single hidden reminder into context after compaction and restores from workbench on session_start/tree", async () => {
		const h = await memoryHost();
		h.pi.registerCommand = () => undefined;
		h.pi.sendMessage = () => undefined;
		h.pi.sendUserMessage = () => undefined;
		piCore(h.pi);

		const runHook = async (name, event, ctx = h.ctx) => {
			let result;
			for (const handler of h.handlers.get(name) ?? []) {
				const out = await handler(event, ctx);
				if (out !== undefined) result = out;
			}
			return result;
		};

		await runHook("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { v: 1, todos: [{ content: "Run QC", status: "in_progress" }] } },
		});
		await runHook("session_compact", { type: "session_compact" });

		const first = await runHook("context", { messages: [{ role: "user", content: "hi" }] });
		expect(first.messages).toHaveLength(2);
		expect(first.messages[1]).toMatchObject({
			role: "custom",
			customType: TODO_REMINDER_CUSTOM_TYPE,
			display: false,
			details: { v: 1, todos: [{ content: "Run QC", status: "in_progress" }] },
		});
		expect(first.messages[1].content).toContain("1. [in_progress] Run QC");

		// Consumed after one injection (other pi-core context hooks may return the unchanged messages array)
		const second = await runHook("context", { messages: [{ role: "user", content: "next" }] });
		expect(second?.messages.filter((m) => m.customType === TODO_REMINDER_CUSTOM_TYPE) ?? []).toHaveLength(0);

		// Branch restore via session_tree from workbench entry
		h.entries.push({
			type: "custom",
			customType: WORKBENCH_ENTRY,
			data: { v: 1, todos: [{ content: "Write report", status: "pending" }], memory: [], updatedAt: "now" },
		});
		await runHook("session_tree", { type: "session_tree" });
		await runHook("session_compact", { type: "session_compact" });
		const restored = await runHook("context", { messages: [] });
		expect(restored.messages[0].content).toContain("1. [pending] Write report");
	});
});
