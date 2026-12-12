import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadWithFallback } from "./local-laya-download.js";
import {
	createDecisionStore,
	DEFAULT_DECISION_SETTINGS,
	LOCAL_LAYA_COLD_START_TIMEOUT_MS,
	LOCAL_LAYA_WARM_TIMEOUT_MS,
} from "./store.js";
import { type LocalLayaRuntime, resolveDecisionTarget } from "./target.js";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("local-laya-download SSRF, byte ceiling, and Range integrity", () => {
	it("blocks intermediate 302 redirect to loopback/metadata IP using manual redirects", async () => {
		const dir = await makeTempDir("laya-ssrf-");
		const calledUrls: string[] = [];
		const mockFetch: typeof fetch = vi.fn(async (input, init) => {
			expect(init?.redirect).toBe("manual");
			const url = String(input);
			calledUrls.push(url);
			if (url.startsWith("https://huggingface.co/")) {
				return new Response(null, {
					status: 302,
					headers: { location: "http://169.254.169.254/latest/meta-data/" },
				});
			}
			return new Response("SHOULD_NOT_BE_REACHED", { status: 200 });
		});

		await expect(
			downloadWithFallback(
				{ fetch: mockFetch },
				{
					stage: "downloading-model",
					label: "laya.fp16.onnx",
					urls: ["https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/laya.fp16.onnx"],
					destPath: join(dir, "laya.fp16.onnx"),
					expectedBytes: 10,
					expectedSha256: "",
				},
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow(/All download mirrors failed/);
		expect(calledUrls).toEqual([
			"https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/laya.fp16.onnx",
		]);
	});

	it("aborts and removes partial file when stream exceeds expectedBytes", async () => {
		const dir = await makeTempDir("laya-limit-");
		const destPath = join(dir, "model.bin");
		const mockFetch: typeof fetch = vi.fn(async () => {
			const stream = new ReadableStream<Uint8Array>({
				start(ctrl) {
					ctrl.enqueue(new Uint8Array(6));
					ctrl.enqueue(new Uint8Array(6));
					ctrl.close();
				},
			});
			return new Response(stream, { status: 200 });
		});
		const task = {
			stage: "downloading-model" as const,
			label: "model.bin",
			urls: ["https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/model.bin"],
			destPath,
			expectedBytes: 10,
			expectedSha256: "",
		};
		await expect(
			downloadWithFallback({ fetch: mockFetch }, task, new AbortController().signal, vi.fn()),
		).rejects.toThrow(/exceeded expected limit/);
		await expect(readFile(destPath)).rejects.toThrow();
	});
});

describe("local-laya-download Range integrity", () => {
	it("clears dirty partial file on bad 206 Content-Range and recovers cleanly on next mirror", async () => {
		const dir = await makeTempDir("laya-range-");
		const destPath = join(dir, "weights.bin");
		const fullPayload = Buffer.from("0123456789ABCDEF");
		const seenRanges: Array<string | undefined> = [];
		const urls = [
			"https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/weights.bin",
			"https://hf-mirror.com/YoungweGao/drone-laya-zh-en-onnx/resolve/main/weights.bin",
			"https://github.com/Gyoungwe/drone-models/releases/download/v1/weights.bin",
		];
		await downloadWithFallback(
			{ fetch: createDirtyRangeFetch(fullPayload, seenRanges) },
			{
				stage: "downloading-model",
				label: "weights.bin",
				urls,
				destPath,
				expectedBytes: 16,
				expectedSha256: "",
			},
			new AbortController().signal,
			vi.fn(),
		);
		expect(seenRanges).toEqual([undefined, "bytes=4-", undefined]);
		expect(await readFile(destPath, "utf8")).toBe("0123456789ABCDEF");
	});
});

describe("local-laya-download IPv6 redirect and truncated 206 fallback", () => {
	it("blocks IPv4-mapped IPv6 redirect", async () => {
		const dir = await makeTempDir("laya-ipv6-");
		const ipv6Fetch: typeof fetch = vi.fn(
			async () =>
				new Response(null, { status: 302, headers: { location: "https://[::ffff:127.0.0.1]/secret" } }),
		);
		await expect(
			downloadWithFallback(
				{ fetch: ipv6Fetch },
				{
					stage: "downloading-model",
					label: "ipv6.bin",
					urls: ["https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/ipv6.bin"],
					destPath: join(dir, "ipv6.bin"),
					expectedBytes: 16,
					expectedSha256: "",
				},
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow(/All download mirrors failed/);
	});

	it("falls back on truncated EOF and truncated 206, then overwrites cleanly on 200 ignoring Range", async () => {
		const dir = await makeTempDir("laya-trunc-");
		const fullPayload = Buffer.from("0123456789ABCDEF");
		const destPath = join(dir, "fallback.bin");
		const fallbackFetch: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			if (url.includes("huggingface.co")) {
				return new Response(new Uint8Array(fullPayload.subarray(0, 4)), { status: 200 });
			}
			if (url.includes("hf-mirror.com")) {
				return new Response(new Uint8Array(fullPayload.subarray(4, 8)), {
					status: 206,
					headers: { "content-range": "bytes 4-7/16" },
				});
			}
			return new Response(new Uint8Array(fullPayload), { status: 200 });
		});
		await downloadWithFallback(
			{ fetch: fallbackFetch },
			{
				stage: "downloading-model",
				label: "fallback.bin",
				urls: [
					"https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/fallback.bin",
					"https://hf-mirror.com/YoungweGao/drone-laya-zh-en-onnx/resolve/main/fallback.bin",
					"https://github.com/Gyoungwe/drone-models/releases/download/v1/fallback.bin",
				],
				destPath,
				expectedBytes: 16,
				expectedSha256: "",
			},
			new AbortController().signal,
			vi.fn(),
		);
		expect(await readFile(destPath, "utf8")).toBe("0123456789ABCDEF");
	});
});

function createDirtyRangeFetch(fullPayload: Buffer, seenRanges: Array<string | undefined>): typeof fetch {
	return vi.fn(async (input, init) => {
		const url = String(input);
		seenRanges.push((init?.headers as Record<string, string> | undefined)?.Range);
		if (url.includes("huggingface.co")) {
			let sent = false;
			const stream = new ReadableStream<Uint8Array>({
				pull(ctrl) {
					if (!sent) {
						sent = true;
						ctrl.enqueue(new Uint8Array(fullPayload.subarray(0, 4)));
					} else {
						ctrl.error(new Error("socket reset"));
					}
				},
			});
			return new Response(stream, { status: 200 });
		}
		if (url.includes("hf-mirror.com")) {
			return new Response(new Uint8Array(fullPayload.subarray(0, 12)), {
				status: 206,
				headers: { "content-range": "bytes 0-11/16" },
			});
		}
		return new Response(new Uint8Array(fullPayload), { status: 200 });
	});
}

describe("resolveDecisionTarget Local Laya cold-start vs warm timeout", () => {
	it("grants cold-start timeout when worker is not running and switches to warm timeout once running", async () => {
		const dir = await makeTempDir("laya-timeout-");
		const store = createDecisionStore(() => dir);
		let workerPid: number | null = null;
		const localLaya = {
			resolveActiveEndpoint: vi.fn(async () => ({
				baseUrl: "http://127.0.0.1:43210/v1",
				apiKey: "tok",
				modelId: "drone-laya-zh-en-v1",
			})),
			getWorkerPid: () => workerPid,
		} as unknown as LocalLayaRuntime;

		const cold = await resolveDecisionTarget({
			settings: { ...DEFAULT_DECISION_SETTINGS, enabled: true, engine: "laya-local" },
			store,
			baseUrl: "https://api.typesafe.ai/v1/",
			localLaya,
		});
		expect(cold?.endpoint.timeoutMs).toBe(LOCAL_LAYA_COLD_START_TIMEOUT_MS);
		expect(cold?.endpoint.timeoutMs).toBeGreaterThan(4500);

		workerPid = 99999;
		const warm = await resolveDecisionTarget({
			settings: { ...DEFAULT_DECISION_SETTINGS, enabled: true, engine: "laya-local" },
			store,
			baseUrl: "https://api.typesafe.ai/v1/",
			localLaya,
		});
		expect(warm?.endpoint.timeoutMs).toBe(LOCAL_LAYA_WARM_TIMEOUT_MS);
	});
});
