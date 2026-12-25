import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assertAllowedLayaUrl,
	LOCAL_LAYA_MANIFEST,
	resolveSupportedLayaPlatform,
} from "../decisions/local-laya-manifest.js";
import { LocalEmbedBridge } from "./local-embed-bridge.js";
import { createLocalEmbedInstaller } from "./local-embed-installer.js";
import {
	BGE_SMALL_ZH_MANIFEST,
	buildEmbedDownloadUrls,
	MULTILINGUAL_E5_SMALL_MANIFEST,
} from "./local-embed-manifest.js";
import { createLocalEmbeddingService } from "./local-embed-service.js";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-fastbrain-embed-svc-"));
	tempDirs.push(dir);
	return dir;
}

function makeUnitVec(seed: number, dim = 384): number[] {
	const raw = Array.from({ length: dim }, (_, i) => Math.sin(seed * 13 + i + 1));
	const norm = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
	return raw.map((v) => v / norm);
}

describe("LocalEmbedBridge isolated worker + loopback HTTP + idle release", () => {
	it("isolates worker in child process, serves /v1/embeddings with Bearer auth, and exits on idle", async () => {
		const dir = await makeTempDir();
		const fakeWorker = join(dir, "fake-embed-worker.mjs");
		await writeFile(
			fakeWorker,
			`
process.send?.({ type: "ready", pid: process.pid, loadMs: 1, dimension: 384 });
process.on("message", (msg) => {
	if (msg.type === "ping") return process.send?.({ id: msg.id, ok: true, result: { pid: process.pid, ready: true } });
	if (msg.type === "shutdown") {
		process.send?.({ id: msg.id, ok: true, result: { closed: true } });
		process.exit(0);
	}
	if (msg.type === "embed") {
		const vectors = msg.payload.texts.map((text) => {
			const v = new Array(384).fill(0);
			v[0] = text.startsWith("query: ") ? 1 : 0;
			v[1] = text.startsWith("passage: ") ? 1 : 0;
			if (v[0] === 0 && v[1] === 0) v[2] = 1;
			return v;
		});
		return process.send?.({ id: msg.id, ok: true, result: { vectors, dimension: 384 } });
	}
});
`,
		);

		const bridge = new LocalEmbedBridge({
			modelDir: dir,
			runtimeDir: dir,
			workerScriptPath: fakeWorker,
			idleTimeoutMs: 80,
		});
		try {
			expect(bridge.getWorkerPid()).toBeNull();
			const ep = await bridge.getEndpoint();
			expect(ep.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);

			// Unauthorized request rejected
			const unauth = await fetch(`${ep.baseUrl}/embeddings`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: ep.modelId, input: ["hello"] }),
			});
			expect(unauth.status).toBe(401);

			// Authorized OpenAI-compatible /v1/embeddings request spawns worker lazily
			const ok = await fetch(`${ep.baseUrl}/embeddings`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${ep.apiKey}`,
				},
				body: JSON.stringify({ model: "__local__", input: ["血管瘤消退"], role: "query" }),
			});
			expect(ok.status).toBe(200);
			const payload = (await ok.json()) as {
				model: string;
				data: Array<{ index: number; embedding: number[] }>;
			};
			expect(payload.model).toBe("__local__");
			expect(payload.data[0].embedding).toHaveLength(384);
			expect(payload.data[0].embedding[0]).toBe(1);

			const pid = bridge.getWorkerPid();
			expect(pid).toBeTypeOf("number");
			expect(pid).not.toBe(process.pid);

			// Wait for idle timeout -> worker exits deterministically (0 MB / 0% CPU)
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(bridge.getWorkerPid()).toBeNull();
			expect(bridge.getRuntimeState()).toBe("ready-idle");
		} finally {
			await bridge.dispose();
		}
	});
});

describe("createLocalEmbeddingService LRU cache + prefixing + validation", () => {
	it("caches query vectors by model+role+text, evicts LRU, and disposes cleanly", async () => {
		const dir = await makeTempDir();
		const seenBatches: string[][] = [];
		let runnerDisposed = false;
		const svc = createLocalEmbeddingService({
			agentDir: () => dir,
			cacheCapacity: 2,
			runner: {
				embed: async (texts) => {
					seenBatches.push([...texts]);
					return {
						dimension: 384,
						vectors: texts.map((t, i) => makeUnitVec(t.length + i)),
					};
				},
				dispose: async () => {
					runnerDisposed = true;
				},
			},
		});

		const first = await svc.embedTexts(["alpha", "beta"], { role: "query" });
		expect(first.dimension).toBe(384);
		expect(first.cachedCount).toBe(0);
		expect(seenBatches.flat()).toEqual(["query: alpha", "query: beta"]);

		// Repeated query hits LRU cache with zero additional worker calls
		const callsBeforeCacheHit = seenBatches.length;
		const second = await svc.embedTexts(["alpha"], { role: "query" });
		expect(second.cachedCount).toBe(1);
		expect(seenBatches).toHaveLength(callsBeforeCacheHit);
		expect(second.vectors[0]).toEqual(first.vectors[0]);

		// Same text with passage role has distinct prefix & cache key
		const passage = await svc.embedTexts(["alpha"], { role: "passage" });
		expect(passage.cachedCount).toBe(0);
		expect(seenBatches.at(-1)).toEqual(["passage: alpha"]);
		expect(svc.getCacheSize()).toBe(3);

		await svc.dispose();
		expect(runnerDisposed).toBe(true);
		expect(svc.getCacheSize()).toBe(0);
		await expect(svc.embedTexts(["alpha"])).rejects.toThrow(/disposed/);
	});

	it("rejects NaN or wrong-dimension vectors from runner", async () => {
		const dir = await makeTempDir();
		const bad = createLocalEmbeddingService({
			agentDir: () => dir,
			runner: {
				embed: async () => ({ dimension: 384, vectors: [[Number.NaN]] }),
			},
		});
		await expect(bad.embedTexts(["test"])).rejects.toThrow(/dimension mismatch/i);
		await bad.dispose();
	});
});

describe("createLocalEmbedInstaller dual-mirror fallback + shared ORT runtime", () => {
	it("reuses shared local-laya runtime and falls back to hf-mirror.com with SHA-256 verification", async () => {
		const platformKey = resolveSupportedLayaPlatform();
		if (!platformKey) return;
		const dir = await makeTempDir();
		const sharedRt = join(dir, "drone", "local-laya", "runtime");
		await mkdir(sharedRt, { recursive: true });
		await writeFile(
			join(sharedRt, ".ready.json"),
			JSON.stringify({
				platformKey,
				ortVersion: LOCAL_LAYA_MANIFEST.runtimes[platformKey].ortVersion,
			}),
		);

		const payloads: Record<string, Buffer> = {
			"onnx/model_quantized.onnx": Buffer.from("quantized-onnx-bytes"),
			"tokenizer.json": Buffer.from('{"version":"1.0"}'),
			"config.json": Buffer.from('{"pad_token_id":1}'),
		};
		const manifest = {
			...MULTILINGUAL_E5_SMALL_MANIFEST,
			files: Object.entries(payloads).map(([relPath, buf]) => ({
				relPath,
				hfPath: relPath,
				bytes: buf.byteLength,
				sha256: createHash("sha256").update(buf).digest("hex"),
			})),
		};

		const requestedUrls: string[] = [];
		const installer = createLocalEmbedInstaller({
			agentDir: () => dir,
			manifest,
			minFreeBytes: 1024,
			statfs: async () => ({ bavail: 1_000_000, bsize: 4096 }),
			fetch: async (input) => {
				const url = String(input);
				requestedUrls.push(url);
				if (url.startsWith("https://huggingface.co/")) {
					return new Response("upstream timeout", { status: 503 });
				}
				const match = Object.entries(payloads).find(([rel]) => url.endsWith(`/${rel}`));
				if (!match) return new Response("not found", { status: 404 });
				return new Response(new Uint8Array(match[1]), {
					status: 200,
					headers: { "content-length": String(match[1].byteLength) },
				});
			},
		});

		const status = await installer.ensureInstalled();
		expect(status.installed).toBe(true);
		expect(status.runtimeReady).toBe(true);
		expect(status.runtimeDir).toBe(sharedRt);
		expect(requestedUrls.some((u) => u.startsWith("https://huggingface.co/"))).toBe(true);
		expect(requestedUrls.some((u) => u.startsWith("https://hf-mirror.com/"))).toBe(true);
	});
});

describe("createLocalEmbedInstaller regional Xet CDN redirects", () => {
	it("builds official HF/mirror URLs for built-in embedding manifests", () => {
		expect(buildEmbedDownloadUrls("onnx/model_quantized.onnx", MULTILINGUAL_E5_SMALL_MANIFEST)).toEqual([
			`https://huggingface.co/${MULTILINGUAL_E5_SMALL_MANIFEST.hfRepo}/resolve/${MULTILINGUAL_E5_SMALL_MANIFEST.pinnedRev}/onnx/model_quantized.onnx`,
			`https://hf-mirror.com/${MULTILINGUAL_E5_SMALL_MANIFEST.hfRepo}/resolve/${MULTILINGUAL_E5_SMALL_MANIFEST.pinnedRev}/onnx/model_quantized.onnx`,
		]);
		expect(buildEmbedDownloadUrls("config.json", BGE_SMALL_ZH_MANIFEST)).toEqual([
			`https://huggingface.co/${BGE_SMALL_ZH_MANIFEST.hfRepo}/resolve/${BGE_SMALL_ZH_MANIFEST.pinnedRev}/config.json`,
			`https://hf-mirror.com/${BGE_SMALL_ZH_MANIFEST.hfRepo}/resolve/${BGE_SMALL_ZH_MANIFEST.pinnedRev}/config.json`,
		]);
	});

	it("follows 302 redirects to regional Xet CDN (us.aws.cdn.hf.co) with SHA-256 verification", async () => {
		const platformKey = resolveSupportedLayaPlatform();
		if (!platformKey) return;
		const dir = await makeTempDir();
		const sharedRt = join(dir, "drone", "local-laya", "runtime");
		await mkdir(sharedRt, { recursive: true });
		await writeFile(
			join(sharedRt, ".ready.json"),
			JSON.stringify({ platformKey, ortVersion: LOCAL_LAYA_MANIFEST.runtimes[platformKey].ortVersion }),
		);
		const payloads: Record<string, Buffer> = {
			"onnx/model_quantized.onnx": Buffer.from("xet-quantized-onnx"),
			"tokenizer.json": Buffer.from('{"xet":true}'),
			"config.json": Buffer.from('{"pad_token_id":1}'),
		};
		const manifest = {
			...MULTILINGUAL_E5_SMALL_MANIFEST,
			files: Object.entries(payloads).map(([relPath, buf]) => ({
				relPath,
				hfPath: relPath,
				bytes: buf.byteLength,
				sha256: createHash("sha256").update(buf).digest("hex"),
			})),
		};
		const seenUrls: string[] = [];
		const installer = createLocalEmbedInstaller({
			agentDir: () => dir,
			manifest,
			minFreeBytes: 1024,
			statfs: async () => ({ bavail: 1_000_000, bsize: 4096 }),
			fetch: async (input) => {
				const url = String(input);
				seenUrls.push(url);
				const match = Object.entries(payloads).find(([rel]) => url.endsWith(`/${rel}`));
				if (!match) return new Response("not found", { status: 404 });
				if (url.startsWith("https://huggingface.co/")) {
					return new Response(null, {
						status: 302,
						headers: {
							location: `https://us.aws.cdn.hf.co/xet-bridge-us/621ffdc136468d709f17434d/${match[0]}`,
						},
					});
				}
				return url.startsWith("https://us.aws.cdn.hf.co/xet-bridge-us/")
					? new Response(new Uint8Array(match[1]), {
							status: 200,
							headers: { "content-length": String(match[1].byteLength) },
						})
					: new Response("unexpected host", { status: 500 });
			},
		});
		const status = await installer.ensureInstalled();
		expect(status.installed).toBe(true);
		expect(seenUrls.some((u) => u.startsWith("https://us.aws.cdn.hf.co/xet-bridge-us/"))).toBe(true);
	});
});

describe("createLocalEmbedInstaller security guardrails (SSRF, port, SHA-256, traversal)", () => {
	it("blocks non-default ports, DNS SSRF to private/IPv4-mapped IPv6, missing SHA-256, and traversal modelId", async () => {
		const platformKey = resolveSupportedLayaPlatform();
		if (!platformKey) return;
		expect(() => assertAllowedLayaUrl("https://huggingface.co:8443/Xenova/a")).toThrow(/port/i);

		const dir = await makeTempDir();
		const sharedRt = join(dir, "drone", "local-laya", "runtime");
		await mkdir(sharedRt, { recursive: true });
		await writeFile(
			join(sharedRt, ".ready.json"),
			JSON.stringify({ platformKey, ortVersion: LOCAL_LAYA_MANIFEST.runtimes[platformKey].ortVersion }),
		);

		expect(() =>
			createLocalEmbedInstaller({
				agentDir: () => dir,
				manifest: { ...MULTILINGUAL_E5_SMALL_MANIFEST, modelId: "../escape" },
			}),
		).toThrow(/Unsafe local embedding modelId/i);

		// SSRF via DNS resolving allowlisted host to IPv4-mapped loopback
		const ssrfInstaller = createLocalEmbedInstaller({
			agentDir: () => dir,
			minFreeBytes: 1024,
			statfs: async () => ({ bavail: 1_000_000, bsize: 4096 }),
			lookup: async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
			fetch: async () => new Response("should-not-connect", { status: 200 }),
		});
		await expect(ssrfInstaller.ensureInstalled()).rejects.toThrow(/private\/reserved IP/i);

		// Fail-closed when manifest omits SHA-256 even if mirror returns HTTP 200
		const noHashInstaller = createLocalEmbedInstaller({
			agentDir: () => dir,
			manifest: {
				...MULTILINGUAL_E5_SMALL_MANIFEST,
				files: MULTILINGUAL_E5_SMALL_MANIFEST.files.map((f) => ({ ...f, bytes: 0, sha256: "" })),
			},
			minFreeBytes: 1024,
			statfs: async () => ({ bavail: 1_000_000, bsize: 4096 }),
			fetch: async () => new Response("payload", { status: 200 }),
		});
		await expect(noHashInstaller.ensureInstalled()).rejects.toThrow(/Missing or invalid expected SHA-256/i);
	});
});

describe("createLocalEmbedInstaller spoofed regional CDN redirect defense", () => {
	it("rejects 302 redirects to spoofed regional CDN domains fail-closed", async () => {
		const platformKey = resolveSupportedLayaPlatform();
		if (!platformKey) return;
		const dir = await makeTempDir();
		const sharedRt = join(dir, "drone", "local-laya", "runtime");
		await mkdir(sharedRt, { recursive: true });
		await writeFile(
			join(sharedRt, ".ready.json"),
			JSON.stringify({ platformKey, ortVersion: LOCAL_LAYA_MANIFEST.runtimes[platformKey].ortVersion }),
		);
		const installer = createLocalEmbedInstaller({
			agentDir: () => dir,
			minFreeBytes: 1024,
			statfs: async () => ({ bavail: 1_000_000, bsize: 4096 }),
			fetch: async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://us.aws.cdn.hf.co.evil.com/xet-bridge-us/model.onnx" },
				}),
		});
		await expect(installer.ensureInstalled()).rejects.toThrow(
			/Disallowed Local Laya download host: us\.aws\.cdn\.hf\.co\.evil\.com/i,
		);
	});
});
