import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalLayaInstaller, validateLocalLayaModelDir } from "./local-laya-installer.js";
import {
	assertAllowedLayaUrl,
	buildLayaDownloadUrls,
	isAllowedLayaHost,
	isLayaPlatformSupported,
	LOCAL_LAYA_MANIFEST,
	type LocalLayaManifest,
} from "./local-laya-manifest.js";
import { extractTarGz } from "./local-laya-tar.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function sha256Hex(buf: Buffer | string): string {
	return createHash("sha256").update(buf).digest("hex");
}

function buildTarGz(entries: Array<{ name: string; content?: Buffer | string; typeFlag?: string }>): Buffer {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const header = Buffer.alloc(512, 0);
		const data = entry.content ? Buffer.from(entry.content) : Buffer.alloc(0);
		header.write(entry.name, 0, 100, "utf8");
		header.write("0000644\0", 100, 8, "utf8");
		header.write("0000000\0", 108, 8, "utf8");
		header.write("0000000\0", 116, 8, "utf8");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
		header.write("00000000000\0", 136, 12, "utf8");
		header.fill(0x20, 148, 156);
		header.write(entry.typeFlag ?? "0", 156, 1, "utf8");
		header.write("ustar\0", 257, 6, "utf8");
		header.write("00", 263, 2, "utf8");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
		chunks.push(header);
		if (data.length > 0) {
			chunks.push(data);
			const pad = (512 - (data.length % 512)) % 512;
			if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
		}
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

function makeFixture(): { manifest: LocalLayaManifest; payloads: Map<string, Buffer> } {
	const rtArchive = buildTarGz([
		{ name: "onnxruntime-node/dist/index.js", content: "module.exports = {};" },
		{ name: "onnxruntime-node/bin/napi-v6/darwin/arm64/ort.node", content: "FAKE-ORT-BIN" },
	]);
	const filesData: Array<[string, string, Buffer]> = [
		["laya.fp16.onnx", "laya.fp16.onnx", Buffer.from("ONNX-GRAPH")],
		["laya.fp16.onnx.data", "laya.fp16.onnx.data", Buffer.from("ONNX-WEIGHTS-DATA-PAYLOAD")],
		["rl_agent_config.json", "rl_agent_config.json", Buffer.from('{"heads":10}')],
		["tokenizer/tokenizer.json", "tokenizer.json", Buffer.from('{"vocab":58724}')],
		["tokenizer/tokenizer_config.json", "tokenizer_config.json", Buffer.from('{"bos_token":"<bos>"}')],
	];
	const payloads = new Map<string, Buffer>();
	payloads.set("runtime/ort-runtime-1.31.1-darwin-arm64.tgz", rtArchive);
	payloads.set("ort-runtime-1.31.1-darwin-arm64.tgz", rtArchive);
	for (const [hfPath, ghAsset, buf] of filesData) {
		payloads.set(hfPath, buf);
		payloads.set(ghAsset, buf);
	}
	const rtSpec = {
		platformKey: "darwin-arm64" as const,
		ortVersion: "1.31.1",
		filename: "ort-runtime-1.31.1-darwin-arm64.tgz",
		hfPath: "runtime/ort-runtime-1.31.1-darwin-arm64.tgz",
		githubAssetName: "ort-runtime-1.31.1-darwin-arm64.tgz",
		bytes: rtArchive.length,
		unpackedBytes: 128,
		sha256: sha256Hex(rtArchive),
	};
	const manifest: LocalLayaManifest = {
		modelId: "drone-laya-zh-en-v1",
		hfRepo: "YoungweGao/drone-laya-zh-en-onnx",
		pinnedRev: "b0b7baffed1c4f4e0ad2dc7c291067de8bf8ac67",
		githubRepo: "Gyoungwe/drone-models",
		githubReleaseTag: "laya-zh-en-v1",
		files: filesData.map(([relPath, githubAssetName, buf]) => ({
			relPath,
			hfPath: relPath,
			githubAssetName,
			bytes: buf.length,
			sha256: sha256Hex(buf),
		})),
		runtimes: {
			"darwin-arm64": rtSpec,
			"win32-x64": { ...rtSpec, platformKey: "win32-x64" },
			"win32-arm64": { ...rtSpec, platformKey: "win32-arm64" },
			"linux-x64": { ...rtSpec, platformKey: "linux-x64" },
		},
	};
	return { manifest, payloads };
}

function makeMockResponse(
	buf: Buffer,
	url: string,
	status = 200,
	headers?: Record<string, string>,
): Response {
	const res = new Response(new Uint8Array(buf), { status, headers });
	Object.defineProperty(res, "url", { value: url });
	return res;
}

describe("local-laya-manifest security and metadata", () => {
	it("locks L0 production HF repo, pinned rev, 5 model files, and 4 platform ORT runtimes", () => {
		expect(LOCAL_LAYA_MANIFEST.hfRepo).toBe("YoungweGao/drone-laya-zh-en-onnx");
		expect(LOCAL_LAYA_MANIFEST.pinnedRev).toBe("b0b7baffed1c4f4e0ad2dc7c291067de8bf8ac67");
		expect(LOCAL_LAYA_MANIFEST.files).toHaveLength(5);
		expect(LOCAL_LAYA_MANIFEST.runtimes["darwin-arm64"].sha256).toBe(
			"328b7d509610e7c8c55465322fab639ba212ccae6925b360d2e196fe5b526027",
		);
		expect(isLayaPlatformSupported("darwin", "arm64")).toBe(true);
		expect(isLayaPlatformSupported("darwin", "x64")).toBe(false);
		expect(buildLayaDownloadUrls("tokenizer/tokenizer.json", "tokenizer.json")).toEqual([
			"https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/b0b7baffed1c4f4e0ad2dc7c291067de8bf8ac67/tokenizer/tokenizer.json",
			"https://hf-mirror.com/YoungweGao/drone-laya-zh-en-onnx/resolve/b0b7baffed1c4f4e0ad2dc7c291067de8bf8ac67/tokenizer/tokenizer.json",
			"https://github.com/Gyoungwe/drone-models/releases/download/laya-zh-en-v1/tokenizer.json",
		]);
	});

	it("enforces strict HTTPS allowlist (exact + regional HF Xet/LFS CDN) and rejects spoofed/invalid hosts", () => {
		const okUrls = [
			"https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/a",
			"https://hf-mirror.com/YoungweGao/drone-laya-zh-en-onnx/resolve/main/a",
			"https://github.com/Gyoungwe/drone-models/releases/download/v1/a",
			"https://objects.githubusercontent.com/a https://release-assets.githubusercontent.com/a",
			"https://cdn-lfs.hf.co/a https://cdn-lfs-us-1.hf.co/a https://cdn-lfs-eu-1.hf.co/repos/a",
			"https://cas-bridge.xethub.hf.co/a https://transfer.xethub.hf.co/v1/file",
			"https://us.aws.cdn.hf.co/xet-bridge-us/621ffdc136468d709f17434d/model.onnx",
			"https://eu.aws.cdn.hf.co/xet-bridge-eu/model.onnx https://ap.aws.cdn.hf.co/xet-bridge-ap/model.onnx",
		].flatMap((s) => s.split(" "));
		for (const ok of okUrls) expect(assertAllowedLayaUrl(ok).protocol).toBe("https:");

		const badUrls = [
			"http://huggingface.co/a http://us.aws.cdn.hf.co/a https://127.0.0.1/a https://10.0.0.5/a",
			"https://172.16.0.1/a https://192.168.1.1/a https://169.254.169.254/latest https://[::1]/a",
			"https://localhost/a https://user:pass@huggingface.co/a https://user@us.aws.cdn.hf.co/a",
			"https://us.aws.cdn.hf.co:8443/a https://evil.example/a https://us.aws.cdn.hf.co.evil.com/a",
			"https://evil-cdn.hf.co/a https://evilxethub.hf.co/a https://cdn.hf.co/a https://xethub.hf.co/a",
			"https://evil.hf.co/a https://a..cdn.hf.co/a https://.cdn.hf.co/a https://us.aws.cdn.hf.co./a",
			"https://us_aws.cdn.hf.co/a",
		].flatMap((s) => s.split(" "));
		for (const bad of badUrls) expect(() => assertAllowedLayaUrl(bad)).toThrow();

		expect(isAllowedLayaHost("US.AWS.CDN.HF.CO")).toBe(true);
		const badHosts = [
			"",
			..."us.aws.cdn.hf.co.evil.com evil-cdn.hf.co evilxethub.hf.co cdn.hf.co xethub.hf.co".split(" "),
			..."evil.hf.co a..cdn.hf.co .cdn.hf.co us.aws.cdn.hf.co. us_aws.cdn.hf.co -us.cdn.hf.co".split(" "),
			"cdn-lfs-.hf.co",
			`${"a".repeat(61)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.cdn.hf.co`,
		];
		for (const host of badHosts) expect(isAllowedLayaHost(host)).toBe(false);
	});
});

describe("local-laya-tar Zip-Slip defense", () => {
	it("rejects path traversal, absolute paths, and symlink entries", async () => {
		const dir = await makeTempDir("laya-tar-");
		for (const badEntries of [
			[{ name: "../escape.txt", content: "x" }],
			[{ name: "/etc/passwd", content: "x" }],
			[{ name: "C:/evil.txt", content: "x" }],
			[{ name: "link", content: "", typeFlag: "2" }],
		]) {
			const tgz = join(dir, `bad-${Math.random().toString(36).slice(2)}.tgz`);
			await writeFile(tgz, buildTarGz(badEntries));
			await expect(extractTarGz(tgz, join(dir, "out"))).rejects.toThrow();
		}
	});
});

function createMirrorFallbackFetch(
	payloads: Map<string, Buffer>,
	seenHosts: string[],
	seenRanges: string[],
): typeof fetch {
	return vi.fn(async (input, init) => {
		const url = String(input);
		const parsed = new URL(url);
		seenHosts.push(parsed.hostname);
		const key = parsed.pathname.split("/resolve/")[1]?.split("/").slice(1).join("/") ?? "";
		const payload = payloads.get(key);
		if (!payload) return makeMockResponse(Buffer.alloc(0), url, 404);
		if (parsed.hostname === "huggingface.co") {
			if (key !== "laya.fp16.onnx.data") return makeMockResponse(Buffer.alloc(0), url, 503);
			const half = payload.subarray(0, 8);
			let sent = false;
			const stream = new ReadableStream<Uint8Array>({
				pull(ctrl) {
					if (!sent) {
						sent = true;
						ctrl.enqueue(new Uint8Array(half));
					} else {
						ctrl.error(new Error("connection reset"));
					}
				},
			});
			const res = new Response(stream, { status: 200 });
			Object.defineProperty(res, "url", { value: url });
			return res;
		}
		const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range;
		if (rangeHeader) {
			seenRanges.push(rangeHeader);
			const start = Number.parseInt(rangeHeader.replace("bytes=", "").replace("-", ""), 10);
			const slice = payload.subarray(start);
			return makeMockResponse(slice, url, 206, {
				"content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
			});
		}
		return makeMockResponse(payload, url, 200);
	});
}

describe("createLocalLayaInstaller download & verify", () => {
	it("falls back to hf-mirror on primary failure, supports Range resume, verifies SHA-256, and installs atomically", async () => {
		const agentDir = await makeTempDir("laya-agent-");
		const { manifest, payloads } = makeFixture();
		const seenHosts: string[] = [];
		const seenRanges: string[] = [];
		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			fetch: createMirrorFallbackFetch(payloads, seenHosts, seenRanges),
			statfs: async () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
			platform: "darwin",
			arch: "arm64",
			manifest,
		});
		const stages: string[] = [];
		installer.onProgress((s) => {
			if (s.progress?.stage) stages.push(s.progress.stage);
		});

		const status = await installer.install();
		expect(status.installed).toBe(true);
		expect(status.runtimeReady).toBe(true);
		expect(status.modelSource).toBe("builtin-hf");
		expect(status.state).toBe("ready-idle");
		expect(seenHosts).toContain("huggingface.co");
		expect(seenHosts).toContain("hf-mirror.com");
		expect(seenRanges).toContain("bytes=8-");
		expect(stages).toEqual(
			expect.arrayContaining([
				"checking",
				"downloading-runtime",
				"downloading-model",
				"verifying",
				"extracting",
				"ready",
			]),
		);
		const layaRoot = join(agentDir, "drone", "local-laya");
		expect((await readdir(layaRoot)).filter((n) => n.startsWith(".staging-"))).toEqual([]);
		expect(
			await readFile(join(layaRoot, "models", "drone-laya-zh-en-v1", "laya.fp16.onnx.data"), "utf8"),
		).toBe("ONNX-WEIGHTS-DATA-PAYLOAD");
		expect(
			await readFile(join(layaRoot, "runtime", "onnxruntime-node", "dist", "index.js"), "utf8"),
		).toContain("module.exports");
		if (process.platform !== "win32") {
			const mode =
				(await stat(join(layaRoot, "models", "drone-laya-zh-en-v1", "laya.fp16.onnx"))).mode & 0o777;
			expect(mode).toBe(0o600);
		}
	});

	it("fails before downloading when free disk space is below 1 GiB", async () => {
		const agentDir = await makeTempDir("laya-disk-");
		const mockFetch = vi.fn();
		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			fetch: mockFetch,
			statfs: async () => ({ bavail: 100, bsize: 4096 }),
			platform: "darwin",
			arch: "arm64",
		});
		await expect(installer.install()).rejects.toThrow(/Insufficient disk space/);
		expect(mockFetch).not.toHaveBeenCalled();
	});
});

describe("createLocalLayaInstaller guardrails & lifecycle", () => {
	it("rejects tampered SHA-256 or unsafe redirect target and cleans staging", async () => {
		const agentDir = await makeTempDir("laya-tamper-");
		const { manifest, payloads } = makeFixture();

		const tamperFetch: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			const key = new URL(url).pathname.split("/resolve/")[1]?.split("/").slice(1).join("/") ?? "";
			const payload =
				key === "laya.fp16.onnx" ? Buffer.from("TAMPERED!!") : (payloads.get(key) ?? Buffer.alloc(0));
			return makeMockResponse(payload, url, 200);
		});
		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			fetch: tamperFetch,
			statfs: async () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
			platform: "darwin",
			arch: "arm64",
			manifest,
		});
		await expect(installer.install()).rejects.toThrow(/SHA-256 mismatch|Size mismatch/);
		const entries = await readdir(join(agentDir, "drone", "local-laya"));
		expect(entries.filter((n) => n.startsWith(".staging-"))).toEqual([]);

		const badRedirectFetch: typeof fetch = vi.fn(async () =>
			makeMockResponse(Buffer.from("x"), "https://127.0.0.1/evil", 200),
		);
		const installer2 = createLocalLayaInstaller({
			agentDir: () => agentDir,
			fetch: badRedirectFetch,
			statfs: async () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
			platform: "darwin",
			arch: "arm64",
			manifest,
		});
		await expect(installer2.install()).rejects.toThrow(/Disallowed Local Laya download host/);
	});
});

describe("createLocalLayaInstaller cancel, import & uninstall", () => {
	it("cancels in-flight install, prevents concurrency, and cleans staging", async () => {
		const agentDir = await makeTempDir("laya-cancel-");
		const { manifest } = makeFixture();
		const slowFetch: typeof fetch = vi.fn((_input, init) => {
			return new Promise<Response>((_res, rej) => {
				init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
			});
		});
		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			fetch: slowFetch,
			statfs: async () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
			platform: "darwin",
			arch: "arm64",
			manifest,
		});
		const p = installer.install();
		await expect(installer.install()).rejects.toThrow(/already in progress/);
		await installer.cancel();
		await expect(p).rejects.toThrow(/canceled/);
		const entries = await readdir(join(agentDir, "drone", "local-laya"));
		expect(entries.filter((n) => n.startsWith(".staging-"))).toEqual([]);
	});

	it("imports valid custom local model dir without copying, rejects invalid dir, and uninstall preserves custom dir", async () => {
		const agentDir = await makeTempDir("laya-import-");
		const customDir = await makeTempDir("laya-custom-");
		const badDir = await makeTempDir("laya-bad-");
		await writeFile(join(customDir, "rl_agent_config.json"), "{}");
		await writeFile(join(customDir, "laya.fp16.onnx"), "onnx");
		await writeFile(join(customDir, "laya.fp16.onnx.data"), "data");
		await writeFile(join(customDir, "tokenizer.json"), "{}");
		await writeFile(join(customDir, "tokenizer_config.json"), "{}");

		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			platform: "darwin",
			arch: "arm64",
		});

		await expect(installer.importLocalModelDir(badDir)).rejects.toThrow(/Invalid Local Laya model directory/);
		const imported = await installer.importLocalModelDir(customDir);
		expect(imported.modelSource).toBe("custom-local");
		expect(imported.modelDir).toBe(customDir);
		expect(imported.runtimeReady).toBe(false);

		const afterUninstall = await installer.uninstall();
		expect(afterUninstall.modelDir).toBeNull();
		expect((await validateLocalLayaModelDir(customDir)).ok).toBe(true);
		await mkdir(join(agentDir, "drone", "local-laya", "models"), { recursive: true });
	});
});
