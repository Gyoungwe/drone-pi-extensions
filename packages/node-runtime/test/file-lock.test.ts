import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { withFileLock, withFileLockSync } from "../src/file-lock.js";

function fixture(cleanup: (fn: () => void) => void) {
	const dir = mkdtempSync(join(tmpdir(), "lock-"));
	cleanup(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "test.lock");
}

it.each(["EEXIST", "EPERM", "EBUSY"])("never retries callback %s", async (code) => {
	const path = fixture(onTestFinished);
	let calls = 0;
	const fail = () => {
		calls++;
		throw Object.assign(new Error(code), { code });
	};
	expect(() => withFileLockSync(path, fail)).toThrow(code);
	await expect(withFileLock(path, fail)).rejects.toThrow(code);
	expect(calls).toBe(2);
	expect(existsSync(path)).toBe(false);
});

it("reclaims a dead owner but preserves replacement tokens", ({ onTestFinished }) => {
	const path = fixture(onTestFinished);
	const owner = {
		host: hostname(),
		pid: 2147483647,
		createdAt: new Date().toISOString(),
		token: "dead",
	};
	writeFileSync(path, JSON.stringify(owner));
	withFileLockSync(path, () => {
		const replacement = { ...owner, pid: process.pid, createdAt: new Date().toISOString(), token: "new" };
		writeFileSync(path, JSON.stringify(replacement));
		expect(() => withFileLockSync(path, () => 0, { timeoutMs: 25, staleMs: 30_000 })).toThrow(/timeout/i);
	});
	expect(JSON.parse(readFileSync(path, "utf8")).token).toBe("new");
});

it("reclaims a stale lock even if pid is alive", ({ onTestFinished }) => {
	const path = fixture(onTestFinished);
	const staleOwner = {
		host: hostname(),
		pid: process.pid,
		createdAt: new Date(Date.now() - 60_000).toISOString(),
		token: "stale",
	};
	writeFileSync(path, JSON.stringify(staleOwner));
	let ran = false;
	withFileLockSync(
		path,
		() => {
			ran = true;
			const current = JSON.parse(readFileSync(path, "utf8")) as { token: string; pid: number };
			expect(current.token).not.toBe("stale");
			expect(current.pid).toBe(process.pid);
		},
		{ timeoutMs: 1000, staleMs: 30_000 },
	);
	expect(ran).toBe(true);
	expect(existsSync(path)).toBe(false);
});

it("rejects symbolic locks", ({ onTestFinished }) => {
	const path = fixture(onTestFinished);
	symlinkSync(`${path}-missing`, path);
	expect(() => withFileLockSync(path, () => 0)).toThrow(/unsafe/i);
});
