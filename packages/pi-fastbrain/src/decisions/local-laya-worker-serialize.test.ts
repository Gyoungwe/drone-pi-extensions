import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { resolveLayaWorkerScriptPath } from "./local-laya-bridge.js";

interface LayaWorkerModule {
	resolveDefaultThreads: () => number;
	handleIpcMessage: (
		runner: { predict: (state: unknown, questions: unknown) => Promise<unknown> },
		msg: { id: number; type: string; payload?: { state?: unknown; questions?: unknown } },
		state: {
			inFlight: number;
			shuttingDown: boolean;
			predictChain: Promise<void>;
			notifyIdle: () => void;
			shutdown: (id?: number) => void;
		},
		reply?: (payload: unknown) => void,
	) => Promise<void>;
}

async function loadWorkerModule(): Promise<LayaWorkerModule> {
	return (await import(pathToFileURL(resolveLayaWorkerScriptPath()).href)) as LayaWorkerModule;
}

function makeWorkerState() {
	return {
		inFlight: 0,
		shuttingDown: false,
		predictChain: Promise.resolve(),
		notifyIdle: vi.fn(),
		shutdown: vi.fn(),
	};
}

it("caps default CPU threads to at most 4", async () => {
	const worker = await loadWorkerModule();
	const threads = worker.resolveDefaultThreads();
	expect(threads).toBeGreaterThanOrEqual(1);
	expect(threads).toBeLessThanOrEqual(4);
});

it("serializes concurrent IPC predict requests so runner.predict never overlaps", async () => {
	const worker = await loadWorkerModule();
	let active = 0;
	let maxConcurrent = 0;
	const order: string[] = [];
	const runner = {
		predict: vi.fn(async (state: unknown) => {
			const seq = (state as { seq: string }).seq;
			active += 1;
			maxConcurrent = Math.max(maxConcurrent, active);
			order.push(`start:${seq}`);
			await new Promise((resolve) => setTimeout(resolve, 15));
			order.push(`end:${seq}`);
			active -= 1;
			return { answers: { seq } };
		}),
	};
	const replies: unknown[] = [];
	const state = makeWorkerState();
	const send = (id: number, seq: string) =>
		worker.handleIpcMessage(
			runner,
			{ id, type: "predict", payload: { state: { seq }, questions: {} } },
			state,
			(m) => replies.push(m),
		);

	await Promise.all([send(1, "a"), send(2, "b"), send(3, "c")]);

	expect(maxConcurrent).toBe(1);
	expect(order).toEqual(["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
	expect(replies).toHaveLength(3);
	expect(state.inFlight).toBe(0);
	expect(state.notifyIdle).toHaveBeenCalledTimes(1);
});

it("does not poison the predict queue when an earlier request throws", async () => {
	const worker = await loadWorkerModule();
	const runner = {
		predict: vi
			.fn()
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValueOnce({ answers: { ok: true } }),
	};
	const replies: Array<{ id: number; ok: boolean; error?: string; result?: unknown }> = [];
	const state = makeWorkerState();
	const send = (id: number) =>
		worker.handleIpcMessage(
			runner,
			{ id, type: "predict", payload: { state: {}, questions: {} } },
			state,
			(m) => replies.push(m as (typeof replies)[number]),
		);

	await Promise.all([send(1), send(2)]);

	expect(replies[0]).toMatchObject({ id: 1, ok: false, error: "boom" });
	expect(replies[1]).toMatchObject({ id: 2, ok: true, result: { answers: { ok: true } } });
});
