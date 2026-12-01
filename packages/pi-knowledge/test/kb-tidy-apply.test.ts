import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { registerTidyTool } from "../src/extension/tidy-tool.js";
import { fakeHost, NOW, OLD, text, tidyFor, writes } from "./helpers/tidy-host.js";

/** T701 — staging, batch apply, undo and moves through the fake broker host. Everything is in memory; no real Vault. */

describe("tidy apply", () => {
	it("stages, applies in batches of at most 50 with write-back checks, and skips changed files", async () => {
		const vault = Object.fromEntries(
			Array.from({ length: 62 }, (_, n) => [`Library/n${n}.md`, `\uFEFF# Note ${n}\n`]),
		);
		const host = fakeHost(vault);
		const tidy = tidyFor(host);
		const planned = await tidy.plan({ revision: 3, categories: ["encoding"] }, null, true);
		expect(planned).toMatchObject({ staged: true, files: 62, counts: { encoding: 62 } });
		expect(await tidy.plan({ revision: 3, categories: ["encoding"] }, null, true)).toMatchObject({
			id: planned.id,
			alreadyStaged: true,
		});
		host.files.set("Library/n0.md", { bytes: Buffer.from("# edited by the user\n"), mtimeMs: OLD });
		host.afterWrite = (path) => {
			if (path === "Library/n1.md") host.files.set(path, { bytes: Buffer.from("sync tool\n"), mtimeMs: NOW });
		};
		const first = await tidy.apply({ revision: 3, planId: planned.id }, null);
		expect(first.items).toHaveLength(50);
		expect(first.remaining).toBe(12);
		expect(first.items.find((item) => item.path === "Library/n0.md")).toMatchObject({
			status: "skipped",
			reason: "changed-since-plan",
		});
		expect(first.items.find((item) => item.path === "Library/n1.md")).toMatchObject({
			status: "failed",
			reason: "readback-mismatch",
		});
		expect(writes(host)).not.toContain("Library/n0.md");
		expect(text(host, "Library/n0.md")).toBe("# edited by the user\n");
		expect(text(host, "Library/n2.md")).toBe("# Note 2\n");
		const second = await tidy.apply({ revision: 3, planId: planned.id }, null);
		expect(second.items.map((item) => item.status)).toEqual(Array(12).fill("applied"));
		expect(second.remaining).toBe(0);
		const written = host.calls.filter((call) => call.name === "files.writeText");
		expect(written.every((call) => typeof call.input.expectedHash === "string")).toBe(true);
	});

	it("defers files edited in the last five minutes unless they are included", async () => {
		const host = fakeHost({ "Library/a.md": "\uFEFF# A\n" });
		host.files.set("Library/a.md", { bytes: Buffer.from("\uFEFF# A\n"), mtimeMs: Date.now() - 60_000 });
		const tidy = tidyFor(host);
		const { id } = await tidy.plan({ revision: 3, categories: ["encoding"] }, null, true);
		const deferred = await tidy.apply({ revision: 3, planId: id }, null);
		expect(deferred.items).toEqual([
			expect.objectContaining({ status: "deferred", reason: "recently-modified" }),
		]);
		expect(writes(host)).toEqual([]);
		const included = await tidy.apply({ revision: 3, planId: id, includeRecent: true }, null);
		expect(included.items).toEqual([expect.objectContaining({ status: "applied" })]);
	});
});

describe("tidy undo and moves", () => {
	it("undoes a whole batch or one file and never overwrites a later edit", async () => {
		const host = fakeHost({
			"Library/a.md": "\uFEFF# A\n",
			"Library/b.md": "\uFEFF# B\n",
			"Library/c.md": "\uFEFF# C\n",
		});
		const tidy = tidyFor(host);
		const { id } = await tidy.plan({ revision: 3, categories: ["encoding"] }, null, true);
		const { batchId } = await tidy.apply({ revision: 3, planId: id }, null);
		const single = await tidy.undo({ revision: 3, batchId, path: "Library/a.md" }, null);
		if (!("items" in single)) throw new Error("expected a text batch");
		expect(single.items).toEqual([expect.objectContaining({ path: "Library/a.md", status: "undone" })]);
		expect(text(host, "Library/a.md")).toBe("\uFEFF# A\n");
		host.files.set("Library/b.md", { bytes: Buffer.from("# B edited later\n"), mtimeMs: NOW });
		const whole = await tidy.undo({ revision: 3, batchId }, null);
		if (!("items" in whole)) throw new Error("expected a text batch");
		expect(whole.items).toEqual([
			expect.objectContaining({ path: "Library/b.md", status: "skipped", reason: "changed-after-apply" }),
			expect.objectContaining({ path: "Library/c.md", status: "undone" }),
		]);
		expect(text(host, "Library/b.md")).toBe("# B edited later\n");
		expect(text(host, "Library/c.md")).toBe("\uFEFF# C\n");
		const [history] = await tidy.history(3, null);
		expect(history?.items.map((item) => item.status)).toEqual(["undone", "applied", "undone"]);
	});

	it("keeps moves as suggestions without files.moveBatch and hands over one list when the host has it", async () => {
		const vault = {
			"Notion/Page 0123456789abcdef0123456789abcdef.md": "# Page\n",
			"Library/link.md": "[[Page 0123456789abcdef0123456789abcdef]]\n",
		};
		const without = fakeHost(vault);
		const plain = tidyFor(without);
		const planA = await plain.plan({ revision: 3, categories: ["moves"] }, null, true);
		expect(await plain.moves({ revision: 3, planId: planA.id }, null)).toEqual({
			status: "suggested",
			moves: [
				{
					from: "Notion/Page 0123456789abcdef0123456789abcdef.md",
					to: "Notion/Page.md",
					reason: "notion-id-name",
				},
			],
		});
		expect(without.calls.some((call) => call.name === "files.writeText")).toBe(false);

		const host = fakeHost(vault, { moveBatch: true });
		const tidy = tidyFor(host);
		const planB = await tidy.plan({ revision: 3, categories: ["moves"] }, null, true);
		const moved = await tidy.moves({ revision: 3, planId: planB.id }, null);
		expect(moved).toMatchObject({ status: "moved", completed: true });
		const batches = host.calls.filter(
			(call) => call.name === "files.moveBatch" && Array.isArray(call.input.moves),
		);
		expect(batches).toHaveLength(1);
		expect(batches[0]?.input.moves).toEqual([
			{ from: "Notion/Page 0123456789abcdef0123456789abcdef.md", to: "Notion/Page.md" },
		]);
		expect(text(host, "Notion/Page.md")).toBe("# Page\n");
		const relinked = await tidy.apply({ revision: 3, planId: planB.id }, null);
		expect(relinked.items).toEqual([expect.objectContaining({ path: "Library/link.md", status: "applied" })]);
		expect(text(host, "Library/link.md")).toBe("[[Page|Page 0123456789abcdef0123456789abcdef]]\n");
	});

	it("lets the read-only bot preview a plan without staging anything", async () => {
		const host = fakeHost({ "Library/a.md": "\uFEFF# A\n" });
		const preview = await tidyFor(host).plan({ revision: 3 }, null, false);
		expect(preview).toMatchObject({ staged: false, files: 1 });
		expect(preview).not.toHaveProperty("changes");
		expect(host.calls.some((call) => call.name.startsWith("state.write"))).toBe(false);
	});
});

describe("tidy relink batching", () => {
	it("reports remaining post-move relinks across batches larger than 50", async () => {
		const target = "Notion/Page 0123456789abcdef0123456789abcdef.md";
		const vault: Record<string, string> = { [target]: "# Page\n" };
		for (let i = 0; i < 55; i++) vault[`Library/r${i}.md`] = "[[Page 0123456789abcdef0123456789abcdef]]\n";
		const host = fakeHost(vault, { moveBatch: true });
		const tidy = tidyFor(host);
		const planned = await tidy.plan({ revision: 3, categories: ["moves"] }, null, true);
		await tidy.moves({ revision: 3, planId: planned.id }, null);
		const batch1 = await tidy.apply({ revision: 3, planId: planned.id }, null);
		expect(batch1.items).toHaveLength(50);
		expect(batch1.remaining).toBe(5);
		const batch2 = await tidy.apply({ revision: 3, planId: planned.id }, null);
		expect(batch2.items).toHaveLength(5);
		expect(batch2.remaining).toBe(0);
	});

	it("holds back a move whose link edit no longer fits its note", async () => {
		const page = "Notion/Page 0123456789abcdef0123456789abcdef.md";
		const vault = {
			[page]: "# Page\n",
			"Library/link.md": "\uFEFF[[Page 0123456789abcdef0123456789abcdef]]\n",
		};
		const host = fakeHost(vault, { moveBatch: true });
		const tidy = tidyFor(host);
		const planned = await tidy.plan({ revision: 3, categories: ["encoding", "moves"] }, null, true);
		await tidy.apply({ revision: 3, planId: planned.id, exclude: ["Library/link.md"] }, null);
		expect(await tidy.moves({ revision: 3, planId: planned.id }, null)).toMatchObject({
			status: "held",
			held: [{ from: page, to: "Notion/Page.md", note: "Library/link.md" }],
		});
		expect(host.calls.filter((call) => Array.isArray(call.input.moves))).toEqual([]);
		expect(host.files.has(page)).toBe(true);
	});
});

describe("tidy model surface", () => {
	it("offers the model only the plan tool, which has no apply input", async () => {
		const manifest = JSON.parse(await readFile(new URL("../plugin.manifest.json", import.meta.url), "utf8"));
		expect(manifest.tools.filter((name: string) => /tidy|apply|undo|move/u.test(name))).toEqual([
			"knowledge_tidy_plan",
		]);
		const tools: Array<{ name: string; parameters: { properties: object } }> = [];
		for (const staging of [true, false])
			registerTidyTool({ registerTool: (tool) => tools.push(tool as never) }, staging, async () => ({}));
		expect(tools.map((tool) => Object.keys(tool.parameters.properties))).toEqual([
			["categories"],
			["categories"],
		]);
	});
});
