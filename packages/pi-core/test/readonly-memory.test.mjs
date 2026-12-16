import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import piCoreReadOnly from "../src/index.readonly.ts";
import { listMemories, saveMemoryAsUser } from "../src/lib.ts";
import { serializeMemory } from "../src/memory/entries.ts";
import { makeMemorySaveTool } from "../src/memory/tool.ts";
import { branded, memoryHost } from "./memory-helpers.mjs";

/** A host that loads only the read-only entry, the way Drone bot sessions do. */
async function readOnlyHost() {
	const h = await memoryHost();
	piCoreReadOnly(h.pi);
	await h.start();
	return h;
}

const note = (name) => ({ type: "feedback", name, body: `${name} body` });

describe("read-only entry: memory_save limited by the session identity", () => {
	it("registers memory_save and no other write tool", async () => {
		const h = await readOnlyHost();
		expect([...h.tools.keys()].sort()).toEqual(["ask_user", "memory_save", "set_status", "workbench_status"]);
		const writers = [...h.tools.values()].filter((tool) => tool.annotations?.readOnlyHint !== true);
		expect(writers.map((tool) => tool.name)).toEqual(["memory_save"]);
	});

	it("leaves an existing memory_save in place, so plain Pi with both entries still writes", async () => {
		const h = await memoryHost();
		h.pi.registerTool(makeMemorySaveTool(h.pi));
		piCoreReadOnly(h.pi);
		await h.start();
		const saved = await h.call("memory_save", note("Plain Pi note"));
		expect(saved.details).toMatchObject({ action: "save", layer: "project", actor: "session:main" });
	});

	it("a writing identity saves into its defaultLayer, reads it back and forgets it", async () => {
		const h = await readOnlyHost();
		h.answer(branded("bot:writer", { defaultLayer: "global", access: { global: "readwrite" } }));
		const saved = await h.call("memory_save", note("Prefers tables"));
		expect(saved.details).toMatchObject({ action: "save", layer: "global", actor: "bot:writer" });
		expect(listMemories({ layer: "global" }).entries).toEqual([
			expect.objectContaining({ file: saved.details.file, author: "bot:writer" }),
		]);
		expect(listMemories({ layer: "project", projectPath: h.project }).entries).toEqual([]);
		const read = await h.call("memory_save", { action: "read", file: saved.details.file });
		expect(read.details).toMatchObject({ layer: "global", entry: { name: "Prefers tables" } });
		const forgot = await h.call("memory_save", { action: "forget", file: saved.details.file });
		expect(forgot.details).toMatchObject({ action: "forget", layer: "global" });
		expect(listMemories({ layer: "global" }).entries).toEqual([]);
	});
});

describe("read-only entry: refusals", () => {
	it("a read-only identity reads but cannot save or forget", async () => {
		const h = await readOnlyHost();
		const existing = saveMemoryAsUser({ layer: "project", projectPath: h.project }, note("Cite GB/T 7714"));
		h.answer(branded("bot:reader", { access: { project: "read" } }));
		await expect(h.call("memory_save", note("Should not land"))).rejects.toThrow(
			"project memory is read-only for this bot",
		);
		await expect(h.call("memory_save", { action: "forget", file: existing.file })).rejects.toThrow(
			"project memory is read-only for this bot",
		);
		const read = await h.call("memory_save", { action: "read", file: existing.file });
		expect(read.details.entry).toMatchObject({ name: "Cite GB/T 7714" });
		expect(listMemories({ layer: "project", projectPath: h.project }).entries).toHaveLength(1);
	});

	it("without an identity answer it only reads", async () => {
		const h = await readOnlyHost();
		const existing = saveMemoryAsUser(
			{ layer: "project", projectPath: h.project },
			note("Works in Shanghai"),
		);
		const read = await h.call("memory_save", { action: "read", file: existing.file });
		expect(read.details.entry).toMatchObject({ name: "Works in Shanghai" });
		const refused = "without one it can only read";
		await expect(h.call("memory_save", note("Should not land"))).rejects.toThrow(refused);
		await expect(h.call("memory_save", { action: "forget", file: existing.file })).rejects.toThrow(refused);
		await expect(h.call("memory_save", { action: "undo", revision: existing.revisionId })).rejects.toThrow(
			refused,
		);
		await expect(h.call("memory_save", { target: "workbench", name: "n", body: "b" })).rejects.toThrow(
			refused,
		);
		expect(listMemories({ layer: "project", projectPath: h.project }).entries).toHaveLength(1);
		expect(h.entries).toEqual([]);
		expect(h.changes).toEqual([]);
	});

	it("a read without an identity does not run the one-time 0.x copy", async () => {
		const h = await readOnlyHost();
		const legacy = join(h.project, ".pi", "memory");
		await mkdir(legacy, { recursive: true });
		const text = serializeMemory({ type: "feedback", name: "Old", description: "Old", body: "b" });
		await writeFile(join(legacy, "feedback_old.md"), text);
		const read = await h.call("memory_save", { action: "read", file: "feedback_old.md" });
		expect(read.details.entry).toBeNull();
		expect(existsSync(join(h.project, ".pi", "pi-core"))).toBe(false);
	});
});
