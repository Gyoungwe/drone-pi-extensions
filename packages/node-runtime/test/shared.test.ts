import { expect, test } from "vitest";
import { pendingCalls } from "../src/pending-calls.js";
import { receiptTone } from "../src/receipt-tone.js";
import { readLimitedText } from "../src/response-text.js";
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

test("readLimitedText preserves limit error when cancel rejects and checks null-body arrayBuffer", async () => {
	const failingStream = new ReadableStream({
		start(controller) {
			controller.enqueue(Buffer.from("123456"));
			controller.close();
		},
		cancel() {
			return Promise.reject(new Error("cancel-boom"));
		},
	});
	await expect(readLimitedText(new Response(failingStream), 4, "limit-exceeded")).rejects.toThrow(
		"limit-exceeded",
	);

	const declaredOverflow = new Response(
		new ReadableStream({
			cancel() {
				return Promise.reject(new Error("header-cancel-boom"));
			},
		}),
		{ headers: { "content-length": "99" } },
	);
	await expect(readLimitedText(declaredOverflow, 4, "declared-overflow")).rejects.toThrow(
		"declared-overflow",
	);

	const fakeNoBody = {
		headers: new Headers(),
		body: null,
		arrayBuffer: async () => new TextEncoder().encode("abcdef").buffer,
	} as unknown as Response;
	await expect(readLimitedText(fakeNoBody, 4, "buffer-overflow")).rejects.toThrow("buffer-overflow");
	await expect(readLimitedText(fakeNoBody, 10, "buffer-overflow")).resolves.toBe("abcdef");
});
