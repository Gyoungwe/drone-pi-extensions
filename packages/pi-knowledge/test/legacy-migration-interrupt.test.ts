import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrateLegacyState } from "../src/core/legacy-migration.js";

/** The next file copy writes half its bytes and then fails, like a crash or a full disk mid-copy. */
const interrupt = vi.hoisted(() => ({ next: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	const halfThenFail = async (from: string, to: string) => {
		interrupt.next = false;
		const bytes = await fs.readFile(from);
		await fs.writeFile(to, bytes.subarray(0, bytes.length >> 1));
		throw Object.assign(new Error("EIO: interrupted copy"), { code: "EIO" });
	};
	return {
		...fs,
		cp: (async (from: string, to: string, options) =>
			interrupt.next ? halfThenFail(from, to) : fs.cp(from, to, options)) as typeof fs.cp,
		copyFile: (async (from: string, to: string, mode?: number) =>
			interrupt.next ? halfThenFail(from, to) : fs.copyFile(from, to, mode)) as typeof fs.copyFile,
	};
});

const roots: string[] = [];
afterEach(async () => {
	interrupt.next = false;
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("never leaves a half-copied file that a retry would keep (T735 re-review)", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-knowledge-legacy-cut-"));
	roots.push(root);
	const legacy = join(root, "drone-state");
	const data = join(root, "agent", "pi-knowledge");
	await mkdir(legacy, { recursive: true });
	const memory = JSON.stringify({ topics: Array.from({ length: 64 }, (_, index) => `topic-${index}`) });
	await writeFile(join(legacy, "topic-memory.json"), memory);

	interrupt.next = true;
	await expect(migrateLegacyState(legacy, data)).rejects.toMatchObject({ code: "EIO" });
	expect((await migrateLegacyState(legacy, data)).status).toBe("migrated");
	expect(await readFile(join(data, "topic-memory.json"), "utf8")).toBe(memory);
	expect((await readdir(data)).sort()).toEqual(["legacy-migrated.json", "topic-memory.json"]);
});
