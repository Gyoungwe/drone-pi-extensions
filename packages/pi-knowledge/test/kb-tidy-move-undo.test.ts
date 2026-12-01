import { describe, expect, it } from "vitest";
import { fakeHost, OLD, text, tidyFor } from "./helpers/tidy-host.js";

/** T701 — a move batch and its link edits are undone as one unit, or not at all. In-memory Vault only. */

const ID = "0123456789abcdef0123456789abcdef";
const PAGE = `Notion/Page ${ID}.md`;
const LINK = `[[Page ${ID}]]\n`;

async function movedAndRelinked() {
	const host = fakeHost(
		{ [PAGE]: "# Page\n", "Library/a.md": LINK, "Library/b.md": LINK },
		{ moveBatch: true },
	);
	const tidy = tidyFor(host);
	const planned = await tidy.plan({ revision: 3, categories: ["moves"] }, null, true);
	const moved = await tidy.moves({ revision: 3, planId: planned.id }, null);
	const relinked = await tidy.apply({ revision: 3, planId: planned.id }, null);
	expect(relinked.items.map((item) => item.status)).toEqual(["applied", "applied"]);
	expect(text(host, "Library/a.md")).toBe(`[[Page|Page ${ID}]]\n`);
	return { host, tidy, moveBatch: (moved as { batchId: string }).batchId, linkBatch: relinked.batchId };
}

describe("tidy move undo", () => {
	it("takes the link edits back together with the moves", async () => {
		const { host, tidy, moveBatch, linkBatch } = await movedAndRelinked();
		await expect(tidy.undo({ revision: 3, batchId: linkBatch }, null)).rejects.toThrow(moveBatch);
		expect(await tidy.undo({ revision: 3, batchId: moveBatch }, null)).toMatchObject({
			completed: true,
			links: 2,
		});
		expect(host.files.has(PAGE)).toBe(true);
		expect(text(host, "Library/a.md")).toBe(LINK);
		expect(text(host, "Library/b.md")).toBe(LINK);
		const history = await tidy.history(3, null);
		expect(history.find((batch) => batch.id === linkBatch)?.items.map((item) => item.status)).toEqual([
			"undone",
			"undone",
		]);
		await expect(tidy.undo({ revision: 3, batchId: moveBatch }, null)).rejects.toThrow("already undone");
	});

	it("undoes nothing when a relinked note changed since, and lists it", async () => {
		const { host, tidy, moveBatch } = await movedAndRelinked();
		const edited = `[[Page|Page ${ID}]] and my new line\n`;
		host.files.set("Library/b.md", { bytes: Buffer.from(edited), mtimeMs: OLD });
		expect(await tidy.undo({ revision: 3, batchId: moveBatch }, null)).toMatchObject({
			status: "blocked",
			items: [{ path: "Library/b.md", status: "skipped", reason: "changed-after-apply" }],
		});
		expect(host.files.has("Notion/Page.md")).toBe(true);
		expect(text(host, "Library/a.md")).toBe(`[[Page|Page ${ID}]]\n`);
		expect(text(host, "Library/b.md")).toBe(edited);
		expect(host.calls.some((call) => call.name === "files.undoMoveBatch")).toBe(false);
	});

	it("puts restored links forward again when the host refuses one restore", async () => {
		const { host, tidy, moveBatch } = await movedAndRelinked();
		const call = host.capabilities.call;
		host.capabilities.call = async (name, input) => {
			if (name === "files.writeText" && (input as { path: string }).path === "Library/b.md")
				throw new Error("denied");
			return call(name, input);
		};
		expect(await tidy.undo({ revision: 3, batchId: moveBatch }, null)).toMatchObject({
			status: "blocked",
			items: [{ path: "Library/b.md", reason: "write-refused: denied" }],
		});
		expect(text(host, "Library/a.md")).toBe(`[[Page|Page ${ID}]]\n`);
		expect(host.files.has("Notion/Page.md")).toBe(true);
	});

	it("puts the links forward again when the host refuses the move undo", async () => {
		const { host, tidy, moveBatch } = await movedAndRelinked();
		const call = host.capabilities.call;
		host.capabilities.call = async (name, input) => {
			if (name === "files.undoMoveBatch" && (input as { batchId?: string }).batchId)
				throw new Error("declined");
			return call(name, input);
		};
		await expect(tidy.undo({ revision: 3, batchId: moveBatch }, null)).rejects.toThrow("declined");
		expect(text(host, "Library/a.md")).toBe(`[[Page|Page ${ID}]]\n`);
		expect(text(host, "Library/b.md")).toBe(`[[Page|Page ${ID}]]\n`);
	});
});
