import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type ClientRequest, type IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DnsLookupFn } from "@gyoungwe/node-runtime/url-guard";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadWithFallback, type LayaDownloadDeps, type LayaDownloadTask } from "./local-laya-download.js";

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

interface MockHttpsCall {
	readonly hostname: string;
	readonly servername: string | undefined;
	readonly pinnedAddress: string;
	readonly pinnedFamily: number;
}

interface MockHttpsReply {
	readonly statusCode: number;
	readonly headers?: IncomingHttpHeaders;
	readonly body?: string;
}

function resolveLookupOption(options: RequestOptions): { address: string; family: number } {
	let address = "";
	let family = 0;
	if (typeof options.lookup === "function") {
		options.lookup(options.hostname ?? "", {}, (_err, addr, fam) => {
			if (typeof addr === "string") {
				address = addr;
				family = fam ?? 0;
			}
		});
	}
	return { address, family };
}

function createMockRequestImpl(
	handler: (options: RequestOptions) => MockHttpsReply,
	calls: MockHttpsCall[],
): NonNullable<LayaDownloadDeps["requestImpl"]> {
	const impl = (options: RequestOptions, cb?: (res: IncomingMessage) => void): ClientRequest => {
		const pinned = resolveLookupOption(options);
		calls.push({
			hostname: String(options.hostname ?? ""),
			servername: typeof options.servername === "string" ? options.servername : undefined,
			pinnedAddress: pinned.address,
			pinnedFamily: pinned.family,
		});
		const reply = handler(options);
		const req = new EventEmitter();
		Object.assign(req, {
			destroy: () => req,
			end: () => {
				const res = new IncomingMessage(new Socket());
				res.statusCode = reply.statusCode;
				res.headers = reply.headers ?? {};
				res.complete = true;
				queueMicrotask(() => {
					cb?.(res);
					if (reply.body) res.push(reply.body);
					res.push(null);
				});
				return req;
			},
		});
		return req as ClientRequest;
	};
	return impl as NonNullable<LayaDownloadDeps["requestImpl"]>;
}

function makeTask(destPath: string, urls: readonly string[], payload: string): LayaDownloadTask {
	return {
		stage: "downloading-model",
		label: "onnx/model_quantized.onnx",
		urls,
		destPath,
		expectedBytes: Buffer.byteLength(payload),
		expectedSha256: "",
	};
}

describe("local-laya-download TUN Fake-IP (198.18.0.0/15) allowlist", () => {
	it("allows pinned HTTPS download and 302 redirect across domains resolving to 198.18.0.0/15 with SNI preserved", async () => {
		const dir = await makeTempDir("laya-fakeip-redirect-");
		const destPath = join(dir, "model_quantized.onnx");
		const payload = "FAKEIP_ONNX_MODEL_PAYLOAD";
		const calls: MockHttpsCall[] = [];
		const lookup: DnsLookupFn = vi.fn(async (hostname) => {
			if (hostname === "huggingface.co") return [{ address: "198.18.4.16", family: 4 }];
			if (hostname === "us.aws.cdn.hf.co") return [{ address: "198.18.4.25", family: 4 }];
			throw new Error(`Unexpected hostname: ${hostname}`);
		});
		const requestImpl = createMockRequestImpl((options) => {
			if (options.hostname === "huggingface.co") {
				return {
					statusCode: 302,
					headers: { location: "https://us.aws.cdn.hf.co/repos/model_quantized.onnx" },
				};
			}
			return {
				statusCode: 200,
				headers: { "content-length": String(Buffer.byteLength(payload)) },
				body: payload,
			};
		}, calls);

		await downloadWithFallback(
			{ lookup, requestImpl },
			makeTask(
				destPath,
				["https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/onnx/model_quantized.onnx"],
				payload,
			),
			new AbortController().signal,
			vi.fn(),
		);

		expect(await readFile(destPath, "utf8")).toBe(payload);
		expect(calls).toEqual([
			{
				hostname: "huggingface.co",
				servername: "huggingface.co",
				pinnedAddress: "198.18.4.16",
				pinnedFamily: 4,
			},
			{
				hostname: "us.aws.cdn.hf.co",
				servername: "us.aws.cdn.hf.co",
				pinnedAddress: "198.18.4.25",
				pinnedFamily: 4,
			},
		]);
	});
});

describe("local-laya-download IPv4-mapped Fake-IP allowlist", () => {
	it("allows domains resolving to IPv4-mapped Fake-IP ::ffff:198.18.4.16", async () => {
		const dir = await makeTempDir("laya-fakeip-v6mapped-");
		const destPath = join(dir, "model_quantized.onnx");
		const payload = "IPV4_MAPPED_FAKEIP_OK";
		const calls: MockHttpsCall[] = [];
		const lookup: DnsLookupFn = vi.fn(async () => [{ address: "::ffff:198.18.4.16", family: 6 }]);
		const requestImpl = createMockRequestImpl(
			() => ({
				statusCode: 200,
				headers: { "content-length": String(Buffer.byteLength(payload)) },
				body: payload,
			}),
			calls,
		);

		await downloadWithFallback(
			{ lookup, requestImpl },
			makeTask(
				destPath,
				["https://hf-mirror.com/YoungweGao/drone-laya-zh-en-onnx/resolve/main/onnx/model_quantized.onnx"],
				payload,
			),
			new AbortController().signal,
			vi.fn(),
		);

		expect(await readFile(destPath, "utf8")).toBe(payload);
		expect(calls).toEqual([
			{
				hostname: "hf-mirror.com",
				servername: "hf-mirror.com",
				pinnedAddress: "::ffff:198.18.4.16",
				pinnedFamily: 6,
			},
		]);
	});
});

describe("local-laya-download TUN Fake-IP SSRF invariants", () => {
	it("rejects direct Fake-IP literals and single-label hostnames even when validateUrl permits them", async () => {
		const dir = await makeTempDir("laya-fakeip-reject-literal-");
		const payload = "SHOULD_NOT_DOWNLOAD";
		const calls: MockHttpsCall[] = [];
		const requestImpl = createMockRequestImpl(() => ({ statusCode: 200, body: payload }), calls);
		const permissiveValidate = (raw: string | URL) => new URL(String(raw));
		const lookup: DnsLookupFn = vi.fn(async () => [{ address: "198.18.4.16", family: 4 }]);

		for (const url of [
			"https://198.18.4.16/model.onnx",
			"https://[::ffff:198.18.4.16]/model.onnx",
			"https://localhost/model.onnx",
			"https://intranet/model.onnx",
		]) {
			await expect(
				downloadWithFallback(
					{ lookup, requestImpl, validateUrl: permissiveValidate },
					makeTask(join(dir, "blocked.onnx"), [url], payload),
					new AbortController().signal,
					vi.fn(),
				),
			).rejects.toThrow(/All download mirrors failed/);
		}
		expect(calls).toHaveLength(0);
	});

	it("still rejects private, loopback, metadata, CGNAT, and ULA addresses resolved for allowed domains", async () => {
		const dir = await makeTempDir("laya-fakeip-reject-private-");
		const payload = "SHOULD_NOT_DOWNLOAD";
		const calls: MockHttpsCall[] = [];
		const requestImpl = createMockRequestImpl(() => ({ statusCode: 200, body: payload }), calls);
		const blockedIps = [
			{ address: "127.0.0.1", family: 4 },
			{ address: "10.0.0.1", family: 4 },
			{ address: "169.254.169.254", family: 4 },
			{ address: "192.168.1.1", family: 4 },
			{ address: "100.64.0.1", family: 4 },
			{ address: "::1", family: 6 },
			{ address: "fc00::1", family: 6 },
		] as const;

		for (const record of blockedIps) {
			const lookup: DnsLookupFn = vi.fn(async () => [record]);
			await expect(
				downloadWithFallback(
					{ lookup, requestImpl },
					makeTask(
						join(dir, "private.onnx"),
						["https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/model.onnx"],
						payload,
					),
					new AbortController().signal,
					vi.fn(),
				),
			).rejects.toThrow(/Refused hostname huggingface\.co resolving to private\/reserved IP/);
		}
		expect(calls).toHaveLength(0);
	});
});

describe("local-laya-download proxy/fetch mode Fake-IP rules", () => {
	it("allows domain Fake-IP and rejects private IPs and direct IP literals in proxy/fetch mode", async () => {
		const dir = await makeTempDir("laya-fakeip-proxy-");
		const destPath = join(dir, "proxy-model.onnx");
		const payload = "PROXY_FAKEIP_PAYLOAD";
		const okLookup: DnsLookupFn = vi.fn(async (hostname) =>
			hostname === "huggingface.co"
				? [{ address: "198.18.4.16", family: 4 }]
				: [{ address: "198.19.255.254", family: 4 }],
		);
		const mockFetch: typeof fetch = vi.fn(async (input) =>
			String(input).startsWith("https://huggingface.co/")
				? new Response(null, { status: 302, headers: { location: "https://us.aws.cdn.hf.co/repos/p.onnx" } })
				: new Response(payload, { status: 200 }),
		);
		const hfUrl = "https://huggingface.co/YoungweGao/drone-laya-zh-en-onnx/resolve/main/proxy-model.onnx";
		await downloadWithFallback(
			{ fetch: mockFetch, lookup: okLookup },
			makeTask(destPath, [hfUrl], payload),
			new AbortController().signal,
			vi.fn(),
		);
		expect(await readFile(destPath, "utf8")).toBe(payload);

		const untouchedFetch: typeof fetch = vi.fn(async () => new Response(payload, { status: 200 }));
		await expect(
			downloadWithFallback(
				{ fetch: untouchedFetch, lookup: vi.fn(async () => [{ address: "192.168.1.1", family: 4 }]) },
				makeTask(join(dir, "blocked-private.onnx"), [hfUrl], payload),
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow(/Refused hostname huggingface\.co resolving to private\/reserved IP/);
		await expect(
			downloadWithFallback(
				{ fetch: untouchedFetch, lookup: okLookup, validateUrl: (raw) => new URL(String(raw)) },
				makeTask(join(dir, "blocked-literal.onnx"), ["https://198.18.4.16/proxy-model.onnx"], payload),
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow(/Refused private, loopback, or metadata IP address/);
		expect(untouchedFetch).not.toHaveBeenCalled();
	});
});
