import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { describe, expect, it } from "vitest";
import { assertSafeHttpsUrl, fetchSafeHttpsText, isPrivateOrReservedIp } from "../src/url-guard.js";

function createFakeHttpsRequest(
	handler: (
		options: RequestOptions,
		res: EventEmitter & { statusCode: number; headers: Record<string, string>; destroy: () => void },
	) => void,
) {
	return ((options: RequestOptions, callback: (res: IncomingMessage) => void): ClientRequest => {
		const req = new EventEmitter() as EventEmitter & {
			end: () => void;
			destroy: (err?: Error) => void;
		};
		req.destroy = () => undefined;
		req.end = () => {
			queueMicrotask(() => {
				const res = new EventEmitter() as EventEmitter & {
					statusCode: number;
					headers: Record<string, string>;
					destroyed: boolean;
					destroy: () => void;
				};
				res.statusCode = 200;
				res.headers = {};
				res.destroyed = false;
				res.destroy = () => {
					res.destroyed = true;
				};
				callback(res as unknown as IncomingMessage);
				handler(options, res);
			});
		};
		return req as unknown as ClientRequest;
	}) as typeof import("node:https").request;
}

describe("url-guard IPv6 hardening", () => {
	it("blocks IPv4-compatible, NAT64, site-local, 6to4, Teredo, documentation, and expanded IPv4-mapped IPv6", () => {
		for (const badIp of [
			"::127.0.0.1",
			"::7f00:1",
			"64:ff9b::169.254.169.254",
			"64:ff9b::127.0.0.1",
			"64:ff9b:1::10.0.0.1",
			"fec0::1",
			"2002:7f00:0001::1",
			"2001:db8::1",
			"2001::1",
			"2001:2::1",
			"2001:10::1",
			"2001:20::1",
			"0:0:0:0:0:ffff:127.0.0.1",
			"0::1",
			"100::1",
		]) {
			expect(isPrivateOrReservedIp(badIp), `expected ${badIp} to be blocked`).toBe(true);
		}

		for (const badUrl of [
			"https://[::127.0.0.1]/SKILL.md",
			"https://[64:ff9b::169.254.169.254]/SKILL.md",
			"https://[fec0::1]/SKILL.md",
			"https://[2002:7f00:0001::1]/SKILL.md",
			"https://[0:0:0:0:0:ffff:127.0.0.1]/SKILL.md",
		]) {
			expect(() => assertSafeHttpsUrl(badUrl), `expected ${badUrl} to throw`).toThrow();
		}

		expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);
		expect(isPrivateOrReservedIp("2001:4860:4860::8888")).toBe(false);
		expect(assertSafeHttpsUrl("https://[2606:4700:4700::1111]/SKILL.md").hostname).toBe(
			"[2606:4700:4700::1111]",
		);
	});
});

describe("url-guard DNS rebinding TOCTOU pinning", () => {
	it("resolves DNS once per hop and pins socket lookup to the verified IP with SNI preserved", async () => {
		let dnsCalls = 0;
		const rebindingDns = async () => {
			dnsCalls += 1;
			if (dnsCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
			return [{ address: "127.0.0.1", family: 4 }];
		};

		let capturedServername: string | undefined;
		let singleLookupResult: { address: string; family?: number } | undefined;
		let allLookupResult: Array<{ address: string; family: number }> | undefined;

		const fakeRequest = createFakeHttpsRequest((options, res) => {
			capturedServername = (options as RequestOptions & { servername?: string }).servername;
			const pinnedLookup = options.lookup as unknown as (
				host: string,
				opts: { all?: boolean },
				cb: (err: Error | null, addr: unknown, fam?: number) => void,
			) => void;
			pinnedLookup("rebind.example", {}, (_err, addr, fam) => {
				singleLookupResult = { address: String(addr), family: fam };
			});
			pinnedLookup("rebind.example", { all: true }, (_err, addrs) => {
				allLookupResult = addrs as Array<{ address: string; family: number }>;
			});
			res.emit("data", Buffer.from("---\nname: ok\n---\n"));
			res.emit("end");
		});

		const result = await fetchSafeHttpsText(
			"https://rebind.example/SKILL.md",
			1024,
			globalThis.fetch,
			rebindingDns,
			fakeRequest,
		);

		expect(result.text).toBe("---\nname: ok\n---\n");
		expect(dnsCalls).toBe(1);
		expect(capturedServername).toBe("rebind.example");
		expect(singleLookupResult).toEqual({ address: "93.184.216.34", family: 4 });
		expect(allLookupResult).toEqual([{ address: "93.184.216.34", family: 4 }]);
	});

	it("destroys response stream immediately when pinned HTTPS body exceeds maxBytes", async () => {
		let destroyed = false;
		const fakeRequest = createFakeHttpsRequest((_options, res) => {
			const origDestroy = res.destroy.bind(res);
			res.destroy = () => {
				destroyed = true;
				origDestroy();
			};
			res.emit("data", Buffer.alloc(64, 65));
			res.emit("data", Buffer.alloc(64, 66));
		});

		await expect(
			fetchSafeHttpsText(
				"https://public.example/SKILL.md",
				100,
				globalThis.fetch,
				async () => [{ address: "93.184.216.34", family: 4 }],
				fakeRequest,
			),
		).rejects.toThrow(/exceeds 100 byte limit/u);
		expect(destroyed).toBe(true);
	});
});
