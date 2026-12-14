import { describe, expect, it } from "vitest";
import { answerTopic, READ_TOPIC } from "../src/extension/topic-request.js";

function createEventBus() {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	return {
		on(topic: string, fn: (payload: unknown) => void) {
			const set = listeners.get(topic) ?? new Set();
			set.add(fn);
			listeners.set(topic, set);
			return () => {
				set.delete(fn);
			};
		},
		emit(topic: string, payload: unknown) {
			for (const fn of listeners.get(topic) ?? []) fn(payload);
		},
	};
}

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 40));

const rejectAfter = (message: string, delayMs: number) =>
	new Promise<never>((_, reject) => {
		setTimeout(() => reject(new Error(message)), delayMs);
	});

async function trackUnhandled(run: () => Promise<void>): Promise<unknown[]> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		await run();
		await flushAsync();
		return unhandled;
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

async function runDualRejectScenario(mode: "first" | "last", expectedError: string) {
	const bus = createEventBus();
	const unhandled = await trackUnhandled(async () => {
		const off1 = answerTopic(bus, READ_TOPIC, () => rejectAfter("listener-1 async failure", 10), "query");
		const off2 = answerTopic(bus, READ_TOPIC, () => rejectAfter("listener-2 async failure", 15), "query");
		let response: Promise<unknown> | undefined;
		bus.emit(READ_TOPIC, {
			v: 1,
			query: "binding",
			input: {},
			cwd: "/tmp",
			reply: (work: Promise<unknown>) => {
				if (mode === "last" || response === undefined) response = work;
			},
		});
		await expect(response).rejects.toThrow(expectedError);
		off1();
		off2();
	});
	expect(unhandled).toEqual([]);
}

describe("answerTopic multi-listener rejection safety", () => {
	it("propagates rejection to awaited reply and avoids unhandledRejection (last wins)", async () => {
		await runDualRejectScenario("last", "listener-2 async failure");
	});

	it("propagates rejection to awaited reply and avoids unhandledRejection (first wins)", async () => {
		await runDualRejectScenario("first", "listener-1 async failure");
	});

	it("preserves single-listener envelope and missing-field rejection contract", async () => {
		const bus = createEventBus();
		const unhandled = await trackUnhandled(async () => {
			const off = answerTopic(bus, READ_TOPIC, async (name, input) => ({ name, input }), "query");
			let okResponse: Promise<unknown> | undefined;
			bus.emit(READ_TOPIC, {
				v: 1,
				query: "binding",
				input: { scope: "project" },
				reply: (work: Promise<unknown>) => {
					okResponse = work;
				},
			});
			await expect(okResponse).resolves.toEqual({
				v: 1,
				query: "binding",
				result: { name: "binding", input: { scope: "project" } },
			});
			let missingFieldResponse: Promise<unknown> | undefined;
			bus.emit(READ_TOPIC, {
				v: 1,
				reply: (work: Promise<unknown>) => {
					missingFieldResponse = work;
				},
			});
			await expect(missingFieldResponse).rejects.toThrow(`${READ_TOPIC} needs a query`);
			off();
		});
		expect(unhandled).toEqual([]);
	});
});
