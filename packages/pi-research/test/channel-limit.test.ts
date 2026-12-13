import { expect, test, vi } from "vitest";
import { readJson } from "../src/core/zotero-channels.js";
import { createResearchConnectorHostLoader } from "../src/research-connectors.js";

test("JSON and Atom propagate TimeoutError and retain HTTP retry classification", async () => {
	const timeout = AbortSignal.abort(new DOMException("deadline", "TimeoutError"));
	const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout);
	try {
		const host = createResearchConnectorHostLoader({
			fetchImpl: async (_, init) => {
				init?.signal?.throwIfAborted();
				return new Response(null, { status: 403 });
			},
		}).load();
		const request = { query: "test", connectorIds: ["semantic-scholar", "arxiv"] };
		const result = await host.search(request);
		expect(result.failures.map(({ message, retryable }) => [message, retryable])).toEqual([
			["deadline", true],
			["deadline", true],
		]);
		timer.mockReturnValue(new AbortController().signal);
		const cancel = vi.fn();
		const hostWithStream = createResearchConnectorHostLoader({
			fetchImpl: async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(Buffer.from("forbidden"));
							controller.close();
						},
						cancel,
					}),
					{ status: 403 },
				),
		}).load();
		expect((await hostWithStream.search(request)).failures.map((failure) => failure.retryable)).toEqual([
			false,
			false,
		]);
		expect(cancel).toHaveBeenCalledTimes(2);
	} finally {
		timer.mockRestore();
	}
});

test("Zotero cancels on byte overflow without draining", async () => {
	const cancel = vi.fn();
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(Buffer.from("中文"));
				controller.enqueue(Buffer.from("!"));
				controller.close();
			},
			cancel,
		}),
	);
	await expect(readJson(response, 5)).rejects.toThrow("too large");
	expect(cancel).toHaveBeenCalledOnce();
});
