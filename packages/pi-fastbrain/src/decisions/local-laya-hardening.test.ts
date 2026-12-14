import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { LocalLayaBridge, resolveLayaWorkerScriptPath } from "./local-laya-bridge.js";
import { createLocalLayaInstaller } from "./local-laya-installer.js";
import { LOCAL_LAYA_MANIFEST, type LocalLayaManifest } from "./local-laya-manifest.js";
import { createLocalLayaRuntime, type LocalLayaRuntime } from "./local-laya-runtime.js";
import { extractTarGz } from "./local-laya-tar.js";

const tempDirs: string[] = [];
const bridges: LocalLayaBridge[] = [];
const runtimes: LocalLayaRuntime[] = [];
const tmp = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	for (const rt of runtimes.splice(0)) await rt.dispose();
	for (const bridge of bridges.splice(0)) await bridge.dispose();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** Fake worker: records its pid in LAYA_MODEL_DIR, delays ready / ping / shutdown by the given ms. */
function fakeWorker(delays: { ready?: number; ping?: number; shutdown?: number }): string {
	const script = join(tmp("laya-hardening-worker-"), "worker.mjs");
	writeFileSync(
		script,
		`import { appendFileSync } from "node:fs";
appendFileSync(process.env.LAYA_MODEL_DIR + "/pids", process.pid + "\\n");
setTimeout(() => process.send({ type: "ready" }), ${delays.ready ?? 0});
process.on("message", (msg) => {
	if (msg.type === "shutdown") return setTimeout(() => process.exit(0), ${delays.shutdown ?? 0});
	if (msg.type === "ping") setTimeout(() => process.send({ id: msg.id, ok: true, result: {} }), ${delays.ping ?? 0});
});
`,
	);
	return script;
}

function bridgeWith(script: string, modelDir: string, idleTimeoutMs = 60_000): LocalLayaBridge {
	const bridge = new LocalLayaBridge({
		modelDir,
		runtimeDir: modelDir,
		workerScriptPath: script,
		nodeBinary: process.execPath,
		idleTimeoutMs,
	});
	bridges.push(bridge);
	return bridge;
}

const pidsIn = (dir: string) =>
	existsSync(join(dir, "pids"))
		? readFileSync(join(dir, "pids"), "utf8").trim().split("\n").filter(Boolean).map(Number)
		: [];

describe("LocalLayaBridge review hardening", () => {
	it("answers 401 (never 500/RangeError) for Bearer tokens of a different byte length", async () => {
		const bridge = bridgeWith(fakeWorker({}), tmp("laya-auth-"));
		const ep = await bridge.getEndpoint();
		for (const token of [
			"x",
			`${ep.apiKey}0`,
			ep.apiKey.slice(1),
			"é".repeat(32),
			`${ep.apiKey.slice(2)}é`,
		]) {
			const res = await fetch(`${ep.baseUrl}/models`, { headers: { authorization: `Bearer ${token}` } });
			expect(res.status).toBe(401);
		}
		const ok = await fetch(`${ep.baseUrl}/models`, { headers: { authorization: `Bearer ${ep.apiKey}` } });
		expect(ok.status).toBe(200);
		expect(bridge.getWorkerPid()).toBeNull();
	});

	it("a stale worker exiting after idle shutdown does not reject its successor's in-flight request", async () => {
		const modelDir = tmp("laya-race-");
		const bridge = bridgeWith(fakeWorker({ ping: 800, shutdown: 400 }), modelDir, 50);
		expect((await bridge.testWarmup()).ok).toBe(true);
		const [first] = pidsIn(modelDir);
		await waitFor(() => bridge.getWorkerPid() === null);
		expect(first !== undefined && isAlive(first)).toBe(true);
		const second = await bridge.testWarmup();
		expect(second).toMatchObject({ ok: true });
		expect(pidsIn(modelDir)).toHaveLength(2);
	});

	it("dispose() during worker startup kills the booting worker instead of orphaning it", async () => {
		const modelDir = tmp("laya-dispose-");
		const bridge = bridgeWith(fakeWorker({ ready: 400 }), modelDir);
		const warmup = bridge.testWarmup();
		await waitFor(() => pidsIn(modelDir).length === 1);
		await bridge.dispose();
		const [pid] = pidsIn(modelDir);
		await waitFor(() => pid !== undefined && !isAlive(pid));
		expect((await warmup).ok).toBe(false);
	});
});

describe("laya-local-worker entrypoint", () => {
	it.skipIf(process.platform === "win32")("starts when launched through a symlinked directory", async () => {
		const real = tmp("laya-entry-real-");
		cpSync(dirname(resolveLayaWorkerScriptPath()), real, { recursive: true });
		const link = join(tmp("laya-entry-link-"), "Resources");
		symlinkSync(real, link, "dir");
		const env = { PATH: process.env.PATH ?? "" };
		const child = fork(join(link, "laya-local-worker.mjs"), ["--worker"], { env, stdio: "pipe" });
		const first = await new Promise<unknown>((done) => {
			child.once("message", done);
			child.once("exit", (code) => done({ exitedSilently: code }));
		});
		expect(first).toEqual({ type: "init_error", error: "LAYA_MODEL_DIR is required" });
	});
});

function tarEntry(name: string, data: Buffer, typeFlag = "0"): Buffer {
	const header = Buffer.alloc(512, 0);
	header.write(name, 0, 100, "utf8");
	header.write("0000644\0", 100, 8, "utf8");
	header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
	header.write(typeFlag, 156, 1, "utf8");
	header.write("ustar\0", 257, 6, "utf8");
	header.fill(0x20, 148, 156);
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
	header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
	return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512, 0)]);
}

function paxRecord(key: string, value: string): string {
	const body = ` ${key}=${value}\n`;
	let len = Buffer.byteLength(body) + 1;
	while (Buffer.byteLength(`${len}${body}`) !== len) len += 1;
	return `${len}${body}`;
}

const tgz = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024, 0)]));

describe("local-laya-tar PAX parsing", () => {
	it("measures PAX record lengths in bytes so a multibyte record cannot hide the path", async () => {
		const dir = tmp("laya-pax-");
		const pax = Buffer.from(paxRecord("comment", "中文注释说明") + paxRecord("path", "models/权重.bin"));
		writeFileSync(
			join(dir, "a.tgz"),
			tgz(tarEntry("PaxHeader", pax, "x"), tarEntry("trunc", Buffer.from("w"))),
		);
		await extractTarGz(join(dir, "a.tgz"), join(dir, "out"));
		expect(readFileSync(join(dir, "out", "models", "权重.bin"), "utf8")).toBe("w");
		expect(existsSync(join(dir, "out", "trunc"))).toBe(false);
	});
});

describe("createLocalLayaInstaller Range resume", () => {
	it("restarts the file from byte 0 when a fallback mirror ignores Range and answers 200", async () => {
		const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
		const runtime = tgz(tarEntry("node_modules/onnxruntime-node/package.json", Buffer.from("{}")));
		const data = Buffer.from("0123456789-ONNX-WEIGHTS");
		const files = LOCAL_LAYA_MANIFEST.files.map((f) => {
			const buf = f.relPath === "laya.fp16.onnx.data" ? data : Buffer.from(f.relPath);
			return { ...f, bytes: buf.length, sha256: sha(buf), buf };
		});
		const rt = {
			...LOCAL_LAYA_MANIFEST.runtimes["darwin-arm64"],
			bytes: runtime.length,
			sha256: sha(runtime),
		};
		const manifest: LocalLayaManifest = {
			...LOCAL_LAYA_MANIFEST,
			files,
			runtimes: { ...LOCAL_LAYA_MANIFEST.runtimes, "darwin-arm64": rt },
		};
		const ranges: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = new URL(String(input));
			const body = url.pathname.endsWith(".tgz")
				? runtime
				: (files.find((f) => url.pathname.endsWith(`/${f.hfPath}`))?.buf ?? Buffer.alloc(0));
			const range = new Headers(init?.headers).get("range");
			if (range) ranges.push(range);
			if (url.hostname === "huggingface.co" && body === data) {
				const stream = new ReadableStream<Uint8Array>({
					start: (c) => c.enqueue(data.subarray(0, 10)),
					pull: (c) => c.error(new Error("connection reset")),
				});
				return new Response(stream, { status: 200 });
			}
			return new Response(new Uint8Array(body), { status: 200 });
		};
		const agentDir = tmp("laya-range-");
		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			fetch: fetchImpl,
			statfs: async () => ({ bavail: 1 << 20, bsize: 4096 }),
			platform: "darwin",
			arch: "arm64",
			manifest,
		});
		expect((await installer.install()).installed).toBe(true);
		expect(ranges).toContain("bytes=10-");
		const installed = join(
			agentDir,
			"drone",
			"local-laya",
			"models",
			manifest.modelId,
			"laya.fp16.onnx.data",
		);
		expect(readFileSync(installed)).toEqual(data);
	});
});

describe("Local Laya Opus §4 install stopWorker", () => {
	it("stops a running worker before starting runtime.install()", async () => {
		const agentDir = tmp("laya-install-stop-");
		const rootDir = join(agentDir, "drone", "local-laya");
		const rtDir = join(rootDir, "runtime");
		const modelDir = join(rootDir, "models", LOCAL_LAYA_MANIFEST.modelId);
		mkdirSync(rtDir, { recursive: true });
		mkdirSync(join(modelDir, "tokenizer"), { recursive: true });
		writeFileSync(
			join(rtDir, ".ready.json"),
			JSON.stringify({ platformKey: "darwin-arm64", ortVersion: "1.31.1" }),
		);
		for (const f of [
			"laya.fp16.onnx",
			"laya.fp16.onnx.data",
			"rl_agent_config.json",
			"tokenizer/tokenizer.json",
			"tokenizer/tokenizer_config.json",
		]) {
			writeFileSync(join(modelDir, f), "{}");
		}
		let pidAtInstallStart: number | null | "unset" = "unset";
		let runtimeRef: LocalLayaRuntime | undefined;
		const localLaya = createLocalLayaRuntime({
			agentDir: () => agentDir,
			rootDir,
			platform: "darwin",
			arch: "arm64",
			statfs: async () => ({ bavail: 1 << 20, bsize: 4096 }),
			fetch: async () => {
				pidAtInstallStart = runtimeRef?.getWorkerPid() ?? null;
				throw new Error("stop-after-check");
			},
			bridgeOverrides: {
				workerScriptPath: fakeWorker({}),
				nodeBinary: process.execPath,
				idleTimeoutMs: 60_000,
			},
		});
		runtimeRef = localLaya;
		runtimes.push(localLaya);

		expect((await localLaya.testConnection(true)).ok).toBe(true);
		const pidBefore = localLaya.getWorkerPid();
		expect(pidBefore).not.toBeNull();
		await expect(localLaya.install()).rejects.toThrow(/All download mirrors failed|stop-after-check/);
		expect(pidAtInstallStart).toBeNull();
		expect(localLaya.getWorkerPid()).toBeNull();
		if (pidBefore !== null) await waitFor(() => !isAlive(pidBefore));
	});
});

describe("Local Laya Opus §4 concurrent import guard", () => {
	it("rejects importLocalModelDir while an install is in progress without disrupting the install", async () => {
		const agentDir = tmp("laya-import-busy-");
		const customDir = tmp("laya-custom-busy-");
		for (const f of [
			"rl_agent_config.json",
			"laya.fp16.onnx",
			"laya.fp16.onnx.data",
			"tokenizer.json",
			"tokenizer_config.json",
		]) {
			writeFileSync(join(customDir, f), "{}");
		}
		const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
		const runtime = tgz(tarEntry("node_modules/onnxruntime-node/package.json", Buffer.from("{}")));
		const files = LOCAL_LAYA_MANIFEST.files.map((f) => {
			const buf = Buffer.from(f.relPath);
			return { ...f, bytes: buf.length, sha256: sha(buf), buf };
		});
		const rt = {
			...LOCAL_LAYA_MANIFEST.runtimes["darwin-arm64"],
			bytes: runtime.length,
			sha256: sha(runtime),
		};
		const manifest: LocalLayaManifest = {
			...LOCAL_LAYA_MANIFEST,
			files,
			runtimes: { ...LOCAL_LAYA_MANIFEST.runtimes, "darwin-arm64": rt },
		};
		let releaseFetch!: () => void;
		const gate = new Promise<void>((res) => {
			releaseFetch = res;
		});
		let gated = false;
		const installer = createLocalLayaInstaller({
			agentDir: () => agentDir,
			platform: "darwin",
			arch: "arm64",
			statfs: async () => ({ bavail: 1 << 20, bsize: 4096 }),
			manifest,
			fetch: async (input) => {
				if (!gated) {
					gated = true;
					await gate;
				}
				const url = new URL(String(input));
				const body = url.pathname.endsWith(".tgz")
					? runtime
					: (files.find((f) => url.pathname.endsWith(`/${f.hfPath}`))?.buf ?? Buffer.alloc(0));
				return new Response(new Uint8Array(body), { status: 200 });
			},
		});
		const installPromise = installer.install();
		await expect(installer.importLocalModelDir(customDir)).rejects.toThrow(
			/Local Laya installation is in progress/,
		);
		expect((await installer.getStatus()).state).toBe("installing");
		releaseFetch();
		const finalStatus = await installPromise;
		expect(finalStatus.installed).toBe(true);
		expect(finalStatus.modelSource).toBe("builtin-hf");
		expect(finalStatus.modelDir).not.toBe(customDir);
	});
});
