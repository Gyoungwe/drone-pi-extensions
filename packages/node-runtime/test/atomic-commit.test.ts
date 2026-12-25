import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { writeFileAtomic, writeFileAtomicSync } from "../src/fs-atomic.js";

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

test("explicitly chmods temp file when mode is set without exactMode", async () => {
	if (process.platform === "win32") return;
	const root = await mkdtemp(join(tmpdir(), "atomic-mode-"));
	try {
		const asyncTarget = join(root, "secret-async.json");
		await writeFile(asyncTarget, "old", "utf8");
		await chmod(asyncTarget, 0o644);
		await writeFileAtomic(asyncTarget, "new-async", { mode: 0o600 });
		expect((await stat(asyncTarget)).mode & 0o777).toBe(0o600);

		const syncTarget = join(root, "secret-sync.json");
		await writeFile(syncTarget, "old", "utf8");
		await chmod(syncTarget, 0o644);
		writeFileAtomicSync(syncTarget, "new-sync", { mode: 0o600 });
		expect((await stat(syncTarget)).mode & 0o777).toBe(0o600);

		// Under standard 0o022 umask, open(..., 0o660) would mask to 0o640 unless explicit chmod runs.
		const umaskAsync = join(root, "group-async.json");
		await writeFileAtomic(umaskAsync, "group-async", { mode: 0o660 });
		expect((await stat(umaskAsync)).mode & 0o777).toBe(0o660);

		const umaskSync = join(root, "group-sync.json");
		writeFileAtomicSync(umaskSync, "group-sync", { mode: 0o660 });
		expect((await stat(umaskSync)).mode & 0o777).toBe(0o660);
	} finally {
		await rm(root, { recursive: true });
	}
});
