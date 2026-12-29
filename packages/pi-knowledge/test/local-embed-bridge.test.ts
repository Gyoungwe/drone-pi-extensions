import { expect, it } from "vitest";
import {
	embedTexts,
	LOCAL_EMBED_EVENT_TOPIC,
	resolveHostLocalEmbedder,
} from "../src/core/semantic-provider.js";
import { awaitSemanticDeadline } from "../src/core/service-evidence.js";

it("resolves the host 384d local embedder over pi-knowledge:local-embed/v1 and embeds texts", async () => {
	const calls: Array<{ texts: string[]; role: string; model: string }> = [];
	const vector384 = Array.from({ length: 384 }, (_, idx) => (idx === 0 ? 1 : 0));
	const fakeEvents = {
		emit(channel: string, data: unknown) {
			if (channel !== LOCAL_EMBED_EVENT_TOPIC || !data || typeof data !== "object") return;
			const req = data as { v?: unknown; embedder?: unknown };
			if (req.v !== 1) return;
			req.embedder = async (texts: string[], options: { model: string; role: "query" | "passage" }) => {
				calls.push({ texts, role: options.role, model: options.model });
				return {
					vectors: texts.map(() => vector384),
					dimension: 384,
					model: "multilingual-e5-small",
				};
			};
		},
	};

	const embedder = resolveHostLocalEmbedder(fakeEvents);
	expect(typeof embedder).toBe("function");

	const out = await embedTexts({ enabled: true, provider: "local", dimension: 384 }, ["RNA-seq DESeq2"], {
		role: "query",
		localEmbedder: embedder,
	});
	expect(out.dimension).toBe(384);
	expect(out.model).toBe("multilingual-e5-small");
	expect(out.vectors).toHaveLength(1);
	expect(calls).toEqual([{ texts: ["RNA-seq DESeq2"], role: "query", model: "__local__" }]);
});

it("returns null gracefully when running standalone without a host listener", () => {
	const standaloneEvents = { emit: () => undefined };
	expect(resolveHostLocalEmbedder(standaloneEvents)).toBeNull();
	expect(resolveHostLocalEmbedder(undefined)).toBeNull();
});

it("returns null gracefully when a host listener throws synchronously", () => {
	const brokenEvents = {
		emit() {
			throw new Error("host bridge unavailable");
		},
	};
	expect(resolveHostLocalEmbedder(brokenEvents)).toBeNull();
});

it("rejects promptly on valid timeoutMs when a host localEmbedder ignores AbortSignal", async () => {
	let invoked = 0;
	const hangingEmbedder = () => {
		invoked += 1;
		return new Promise<never>(() => undefined);
	};
	await expect(
		embedTexts({ enabled: true, provider: "local", dimension: 384, timeoutMs: 500 }, ["timeout check"], {
			role: "query",
			localEmbedder: hangingEmbedder,
		}),
	).rejects.toThrow(/Semantic provider timeout/);
	expect(invoked).toBe(1);
});

it("does not invoke host localEmbedder when AbortSignal is already aborted", async () => {
	let invoked = 0;
	const controller = new AbortController();
	controller.abort(new Error("caller pre-aborted"));
	const embedder = async () => {
		invoked += 1;
		return { vectors: [[1]], dimension: 1 };
	};
	await expect(
		embedTexts({ enabled: true, provider: "local", dimension: 1 }, ["skip me"], {
			role: "query",
			signal: controller.signal,
			localEmbedder: embedder,
		}),
	).rejects.toThrow(/caller pre-aborted/);
	expect(invoked).toBe(0);
});

it("does not emit unhandledRejection when a raced semantic provider rejects after abort", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		const controller = new AbortController();
		let rejectLate!: (err: Error) => void;
		const lateRejection = new Promise<never>((_resolve, reject) => {
			rejectLate = reject;
		});
		const race = awaitSemanticDeadline(lateRejection, controller);
		controller.abort();
		await expect(race).rejects.toThrow(/timed out/);
		rejectLate(new Error("late provider failure"));

		const preAborted = new AbortController();
		preAborted.abort();
		await expect(
			awaitSemanticDeadline(Promise.reject(new Error("pre-aborted provider failure")), preAborted),
		).rejects.toThrow(/timed out/);

		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});
