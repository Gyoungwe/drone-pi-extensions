import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEmbedCoordinator } from "./local-embed-queue.js";
import { createLocalEmbeddingService } from "./local-embed-service.js";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-fastbrain-pm-"));
	tempDirs.push(dir);
	return dir;
}

function unitVec(seed: number, dim = 384): number[] {
	const v = new Array<number>(dim).fill(0);
	v[seed % dim] = 1;
	return v;
}

describe("PM-417 concurrent in-flight dedup & reference-counted cancellation", () => {
	it("deduplicates concurrent identical requests and does not abort shared work when only one waiter cancels", async () => {
		const dir = await makeTempDir();
		let runnerCalls = 0;
		let underlyingAborted = false;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const svc = createLocalEmbeddingService({
			agentDir: () => dir,
			runner: {
				embed: async (texts, opts) => {
					runnerCalls += 1;
					opts?.signal?.addEventListener("abort", () => {
						underlyingAborted = true;
					});
					await gate;
					return { dimension: 384, vectors: texts.map((_, i) => unitVec(i + 1)) };
				},
			},
		});

		const abortA = new AbortController();
		const pA = svc.embedTexts(["  血管瘤消退机制\r\n"], { role: "query", signal: abortA.signal });
		const pB = svc.embedTexts(["血管瘤消退机制"], { role: "query" });
		const pC = svc.embedTexts(["血管瘤消退机制"], { role: "query" });

		// Cancel waiter A only -> shared task stays alive for B and C
		abortA.abort(new Error("caller A canceled"));
		await expect(pA).rejects.toThrow(/caller A canceled/);
		expect(underlyingAborted).toBe(false);

		release();
		const [resB, resC] = await Promise.all([pB, pC]);
		expect(runnerCalls).toBe(1);
		expect(resB.vectors[0]).toEqual(resC.vectors[0]);

		const diag = svc.getDiagnostics();
		expect(diag.embedCallCount).toBe(3);
		expect(diag.inFlightDedupCount).toBe(2);
		expect(diag.embedTimeoutCount).toBe(0);
		await svc.dispose();
	});

	it("aborts underlying task when all waiters time out and exposes embedTimeoutRate", async () => {
		const dir = await makeTempDir();
		let underlyingAborted = false;
		const svc = createLocalEmbeddingService({
			agentDir: () => dir,
			runner: {
				embed: (_texts, opts) =>
					new Promise((_, reject) => {
						opts?.signal?.addEventListener("abort", () => {
							underlyingAborted = true;
							reject(new Error("underlying aborted"));
						});
					}),
			},
		});

		await expect(svc.embedTexts(["slow query"], { role: "query", timeoutMs: 30 })).rejects.toThrow(
			/timed out/i,
		);
		expect(underlyingAborted).toBe(true);
		const diag = svc.getDiagnostics();
		expect(diag.embedCallCount).toBe(1);
		expect(diag.embedTimeoutCount).toBe(1);
		expect(diag.embedTimeoutRate).toBe(1);

		// Multi-text batch timeout counts once per call (rate stays <= 1) and increments on 2nd+ timeout
		await expect(
			svc.embedTexts(["slow-a", "slow-b", "slow-c"], { role: "query", timeoutMs: 25 }),
		).rejects.toThrow(/timed out/i);
		const diag2 = svc.getDiagnostics();
		expect(diag2.embedCallCount).toBe(2);
		expect(diag2.embedTimeoutCount).toBe(2);
		expect(diag2.embedTimeoutRate).toBe(1);
		await svc.dispose();
	});
});

describe("PM-417 coordinator synchronous throw cleanup", () => {
	it("does not leak inFlight entry when compute throws synchronously", async () => {
		const coord = new LocalEmbedCoordinator(64);
		let calls = 0;
		await expect(
			coord.resolveKey(
				"sync-boom",
				() => {
					calls += 1;
					throw new Error("sync boom");
				},
				{},
			),
		).rejects.toThrow(/sync boom/);
		const recovered = await coord.resolveKey(
			"sync-boom",
			async () => {
				calls += 1;
				return [1, 0];
			},
			{},
		);
		expect(calls).toBe(2);
		expect(recovered.vector).toEqual([1, 0]);
	});
});

describe("PM-474 structured local embedding status JSON round-trip fidelity", () => {
	it("exposes plain JSON-serializable unavailability and downloadError fields on getLocalEmbeddingStatus", async () => {
		const dir = await makeTempDir();
		const svc = createLocalEmbeddingService({
			agentDir: () => dir,
			installerOptions: {
				minFreeBytes: 1024,
				statfs: async () => ({ bavail: 1_000_000, bsize: 4096 }),
				fetch: async () => new Response("mirror down", { status: 503 }),
			},
		});

		const initial = await svc.getLocalEmbeddingStatus();
		expect(initial.installed).toBe(false);
		expect(initial.embeddingUnavailableReason).toBe("not-installed");
		expect(JSON.parse(JSON.stringify(initial))).toEqual(initial);

		await expect(svc.ensureLocalEmbeddingInstalled()).rejects.toThrow();
		const failed = await svc.getLocalEmbeddingStatus();
		expect(failed.state).toBe("error");
		expect(failed.embeddingUnavailableReason).toBe("download-failed");
		expect(failed.downloadError).toMatch(/503|failed|not supported/i);
		expect(failed.embedCallCount).toBe(0);
		expect(failed.embedTimeoutRate).toBe(0);
		expect(JSON.parse(JSON.stringify(failed))).toEqual(failed);
		await svc.dispose();
	});
});
