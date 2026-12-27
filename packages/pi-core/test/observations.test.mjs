import { expect, it, vi } from "vitest";
import {
	copyProjectMemories,
	importObservations,
	listMemories,
	projectMemoryCount,
	saveMemoryAsUser,
} from "../src/lib.ts";
import { registerObservations } from "../src/memory/observations.ts";
import { memoryBulkPrompt } from "../src/memory/prompt.ts";
import { branded, memoryHost } from "./memory-helpers.mjs";

async function setup(trusted = true) {
	const h = await memoryHost({ trusted });
	const commands = new Map();
	h.pi.registerCommand = (name, c) => commands.set(name, c);
	h.pi.getSettings = () => ({
		"pi-core": { summaryModel: "local/small", memoryPolicyMode: "strict_approval" },
	});
	h.events.on("pi-fastbrain:decide/v1", (req) => {
		if (req.question === "memory-write-gate.v1") {
			req.answer(
				Promise.resolve({
					traceId: "gate-obs-test",
					source: "model",
					verdicts: { worthMemory: { value: true, confidence: 0.92 } },
				}),
			);
		}
	});
	h.ctx.modelRegistry = {
		find: () => ({}),
		complete: async () => ({
			stopReason: "stop",
			content: [
				{
					type: "text",
					text: JSON.stringify({
						title: "Format",
						body: "Always use TSV.",
						basis: "user-stated",
						quote: "Remember to use TSV.",
					}),
				},
			],
		}),
	};
	registerObservations(h.pi);
	const fire = (name, event) => h.handlers.get(name)?.[0]?.(event, h.ctx);
	const propose = async () => {
		await fire("agent_end", {
			messages: [
				{ role: "user", content: "Remember to use TSV." },
				{ role: "assistant", content: [{ type: "text", text: "Agreed." }] },
			],
		});
		await fire("agent_settled", { aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 30));
	};
	return { ...h, fire, propose, review: () => commands.get("memory-review").handler("", h.ctx) };
}
it("gates observations and proposals by trust", async () => {
	const h = await setup(false);
	expect(h.handlers.has("tool_result")).toBe(false);
	await h.propose();
	expect(h.entries).toHaveLength(0);
});
it("keeps raw tool data out and saves only a confirmed summary", async () => {
	const h = await setup();
	expect(h.handlers.has("tool_result")).toBe(false);
	await h.propose();
	expect(memoryBulkPrompt(h.project, null, null)).toBe("");
	h.ctx.ui.select = async (_, options) => options[0];
	await h.review();
	expect(memoryBulkPrompt(h.project, null, null)).toContain("Always use TSV.");
});
it("does not propose when both layers are read-only", async () => {
	const h = await setup();
	h.answer(branded("bot:main", { access: { project: "read", global: "off" } }));
	await h.propose();
	expect(h.entries).toHaveLength(0);
});

it("imports empty observations once, refuses changed content and skips promoted bodies", async () => {
	const h = await setup();
	const loc = { layer: "project", projectPath: h.project };
	const rows = [
		{ id: 1, title: "Edited", kind: "change", body: "" },
		{ id: 2, title: "Moved", kind: "note", body: "archived", promoted_to: "vault" },
	];
	expect(importObservations(loc, "source", rows)).toEqual({ inserted: 2, verified: 2 });
	expect(importObservations(loc, "source", rows)).toEqual({ inserted: 0, verified: 2 });
	expect(listMemories(loc).entries).toHaveLength(2);
	expect(memoryBulkPrompt(h.project, null, null)).not.toContain("archived");
	expect(() => importObservations(loc, "source", [{ ...rows[0], body: "changed" }])).toThrow("conflict");
});

it("copies project memories without overwriting same-title files", async () => {
	const { project, agentDir } = await setup();
	const source = { layer: "project", projectPath: project };
	const target = { layer: "project", projectPath: agentDir };
	saveMemoryAsUser(source, { name: "Study", body: "source", type: "project" });
	saveMemoryAsUser(target, { name: "Study", body: "target", type: "project" });
	expect(projectMemoryCount(project)).toBe(1);
	expect(copyProjectMemories(project, agentDir)).toBe(1);
	copyProjectMemories(project, agentDir);
	expect(
		listMemories(target)
			.entries.map((e) => e.body)
			.sort(),
	).toEqual(["source", "target"]);
});

it("keeps the final body after the former 16k budget in the same block", async () => {
	const h = await setup();
	const body = "x".repeat(17000) + "END";
	saveMemoryAsUser({ layer: "project", projectPath: h.project }, { type: "project", name: "Long", body });
	saveMemoryAsUser({ layer: "global" }, { type: "feedback", name: "Last", body: "global tail" });
	const bulk = memoryBulkPrompt(h.project, null, null);
	expect(bulk).toContain(body);
	expect(bulk).toContain("global tail");
});

it.each([
	["host/fast", "host", "fast"],
	[undefined, "local", "small"],
])("uses the summary model with host setting %s", async (setting, provider, id) => {
	const h = await setup();
	if (setting)
		h.events.on("pi-harness:summary-model/v1", (req) => {
			if (req.v === 1) req.answer({ summaryModel: setting });
		});
	const find = vi.spyOn(h.ctx.modelRegistry, "find");
	await h.propose();
	expect(find).toHaveBeenCalledWith(provider, id);
	expect(h.entries[0].data.suggestedContent).toBe("Always use TSV.");
});

it("skips auto-proposal cleanly when summaryModel is unconfigured (zero raw leakage)", async () => {
	const h = await setup();
	h.pi.getSettings = () => ({});
	const notify = vi.spyOn(h.ctx.ui, "notify");
	await h.propose();
	expect(h.entries).toHaveLength(0);
	expect(notify).not.toHaveBeenCalled();
	expect(memoryBulkPrompt(h.project, null, null)).toBe("");
});

it("does not save a cancelled or dismissed proposal", async () => {
	const h = await setup();
	await h.propose();
	h.ctx.ui.select = async () => undefined;
	await h.review();
	expect(h.entries).toHaveLength(1);
	h.ctx.ui.select = async () => "discard";
	await h.review();
	expect(h.entries.at(-1).customType).toBe("pi-core.memory-resolution.v1");
	expect(memoryBulkPrompt(h.project, null, null)).toBe("");
});
