import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { writeFileAtomic } from "../src/fs-atomic.js";

test("a rejected commit leaves no temporary file or rename", async () => {
	const root = await mkdtemp(join(tmpdir(), "atomic-"));
	const dir = join(root, "private");
	const renameImpl = vi.fn();
	try {
		await expect(
			writeFileAtomic(join(dir, "state"), "state", {
				mkdir: true,
				dirMode: 0o700,
				mode: 0o600,
				renameImpl,
				beforeCommit: async () => {
					throw new Error("stale");
				},
			}),
		).rejects.toThrow("stale");
		expect(renameImpl).not.toHaveBeenCalled();
		expect(await readdir(dir)).toEqual([]);
		if (process.platform !== "win32") expect((await stat(dir)).mode & 0o777).toBe(0o700);
	} finally {
		await rm(root, { recursive: true });
	}
});
