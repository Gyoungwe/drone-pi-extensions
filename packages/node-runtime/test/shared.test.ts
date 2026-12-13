import { expect, test } from "vitest";
import { pendingCalls } from "../src/pending-calls.js";
import { receiptTone } from "../src/receipt-tone.js";
import { isSensitivePath } from "../src/sensitive-path.js";

test("rejects normalized sensitive roots, not siblings", () => {
	for (const path of [
		"/ETC/file",
		"/home/test/.SSH/key",
		"C:\\Windows\\file",
		"/home/test/.pi/agent/auth.json",
	]) {
		expect(isSensitivePath(path, "/home/test")).toBe(true);
	}
	expect(isSensitivePath("/etcetera", "/home/test")).toBe(false);
});

test("drains rejected calls without changing their outcome", async () => {
	const calls = pendingCalls();
	const running = calls.track(Promise.reject(new Error("closed")));
	await calls.drain();
	await expect(running).rejects.toThrow("closed");
});

test("receipt tones remain presentation only", () => {
	expect(["已保存", "blocked", "unknown", "other"].map(receiptTone)).toEqual([
		"ok",
		"error",
		"muted",
		"warn",
	]);
});
