import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/digest.js";
import { resolveSafeRelativeFile } from "../src/path-safety.js";
import { Check, Type } from "../src/schema.js";
import {
	buildPinnedLookup,
	FAKE_IP_CIDR,
	ipInCidr,
	isPublicIp,
	requestPinnedHttps,
} from "../src/url-guard.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("node-runtime schema hardening (T841 review)", () => {
	it("rejects Object.prototype keys when additionalProperties is false", () => {
		const strict = Type.Object({ a: Type.String() }, { additionalProperties: false });
		expect(Check(strict, { a: "ok", toString: "evil" })).toBe(false);
		expect(Check(strict, { a: "ok", constructor: 123 })).toBe(false);
		expect(Check(strict, { a: "ok", hasOwnProperty: true })).toBe(false);
	});

	it("emits standard JSON Schema without ~kind, preserves Record key pattern, and validates patternProperties", () => {
		const unknownSchema = Type.Unknown() as Record<string, unknown>;
		expect("~kind" in unknownSchema).toBe(false);

		const litSchema = Type.Literal("ok") as Record<string, unknown>;
		expect(litSchema.type).toBe("string");
		expect(litSchema.const).toBe("ok");

		const envSchema = Type.Record(
			Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
			Type.String({ maxLength: 8 }),
		) as Record<string, unknown>;
		expect("~kind" in envSchema).toBe(false);
		expect("additionalProperties" in envSchema).toBe(false);
		expect(Object.keys(envSchema.patternProperties as Record<string, unknown>)).toEqual([
			"^[A-Za-z_][A-Za-z0-9_]*$",
		]);

		expect(Check(envSchema as never, { GOOD_KEY: "ok" })).toBe(true);
		expect(Check(envSchema as never, { GOOD_KEY: "too-long-value" })).toBe(false);
		expect(
			Check(
				{
					type: "object",
					patternProperties: { "^[A-Z]+$": { type: "string" } },
					additionalProperties: false,
				} as never,
				{ bad: "x" },
			),
		).toBe(false);
	});

	it("handles ECMA-262 regex escapes in pattern without crashing and deep-compares uniqueItems", () => {
		const dashed = Type.String({ pattern: "^[a-z\\-]+$" });
		expect(Check(dashed, "a-b")).toBe(true);
		expect(Check(dashed, "A")).toBe(false);

		const uniqueObjs = Type.Array(Type.Object({ a: Type.Number(), b: Type.Number() }), {
			uniqueItems: true,
		});
		expect(
			Check(uniqueObjs, [
				{ a: 1, b: 2 },
				{ b: 2, a: 1 },
			]),
		).toBe(false);
	});
});

describe("node-runtime url-guard hardening (T841 review)", () => {
	it("blocks RFC 8215 local-use NAT64 64:ff9b:1::/48 and matches uncompressed IPv4-mapped IPv6 in ipInCidr", () => {
		expect(isPublicIp("64:ff9b::1.2.3.4")).toBe(true);
		expect(isPublicIp("64:ff9b:1::8.8.8.8")).toBe(false);
		expect(isPublicIp("64:ff9b:ffff::8.8.8.8")).toBe(false);
		expect(ipInCidr("0:0:0:0:0:ffff:198.18.0.1", FAKE_IP_CIDR)).toBe(true);
		expect(ipInCidr("0000:0000:0000:0000:0000:ffff:c612:0001", FAKE_IP_CIDR)).toBe(true);
	});

	it("enforces https protocol, agent: false, stripped case-insensitive Host, 2-arg lookup, and premature close error", async () => {
		await expect(
			requestPinnedHttps(new URL("http://example.com/"), { address: "93.184.216.34", family: 4 }),
		).rejects.toThrow(/https/i);

		let seenOpts: RequestOptions | undefined;
		const requestImpl = ((opts: RequestOptions, cb: (res: IncomingMessage) => void) => {
			seenOpts = opts;
			const req = new PassThrough() as unknown as ReturnType<typeof import("node:https").request>;
			req.destroy = (() => req) as typeof req.destroy;
			queueMicrotask(() => {
				const res = new PassThrough() as unknown as IncomingMessage;
				res.statusCode = 200;
				res.headers = {};
				res.complete = false;
				cb(res);
				res.emit("close");
			});
			return req;
		}) as unknown as typeof import("node:https").request;

		await expect(
			requestPinnedHttps(
				new URL("https://example.com/data"),
				{ address: "93.184.216.34", family: 4 },
				{ headers: { Host: "evil.example", accept: "text/plain" }, requestImpl, timeoutMs: 2000 },
			),
		).rejects.toThrow(/closed|truncated|aborted/i);

		expect(seenOpts?.agent).toBe(false);
		const headers = (seenOpts?.headers ?? {}) as Record<string, string>;
		expect(Object.keys(headers).filter((k) => k.toLowerCase() === "host")).toEqual(["host"]);
		expect(headers.host).toBe("example.com");

		const lookup = buildPinnedLookup({ address: "93.184.216.34", family: 4 }) as unknown as (
			host: string,
			cb: (err: Error | null, addr: string, fam: number) => void,
		) => void;
		let got: [string, number] | undefined;
		lookup("example.com", (_e, addr, fam) => {
			got = [addr, fam];
		});
		expect(got).toEqual(["93.184.216.34", 4]);
	});
});

describe("node-runtime path-safety & digest hardening (T841 review)", () => {
	it("rejects .. traversal in resolveSafeRelativeFile before probing outside rootDir", async () => {
		const root = mkdtempSync(join(tmpdir(), "nr-path-root-"));
		const outside = mkdtempSync(join(tmpdir(), "nr-path-out-"));
		tempDirs.push(root, outside);
		writeFileSync(join(outside, "secret.txt"), "secret", "utf8");
		symlinkSync(join(outside, "secret.txt"), join(outside, "link.txt"));

		await expect(
			resolveSafeRelativeFile(root, "../nonexistent-outside.txt", { label: "test" }),
		).rejects.toThrow(/escape|relative|unsafe|invalid/i);
		await expect(resolveSafeRelativeFile(root, "sub/../../secret.txt", { label: "test" })).rejects.toThrow(
			/escape|relative|unsafe|invalid/i,
		);
	});

	it("produces valid JSON for sparse arrays, Date.toJSON, and omits function/symbol object entries", () => {
		const sparse: unknown[] = [];
		sparse[2] = 1;
		expect(canonicalJson(sparse)).toBe("[null,null,1]");
		expect(() => JSON.parse(canonicalJson(sparse))).not.toThrow();

		const d1 = new Date("2026-01-01T00:00:00.000Z");
		const d2 = new Date("2026-01-02T00:00:00.000Z");
		expect(canonicalJson({ at: d1 })).toBe('{"at":"2026-01-01T00:00:00.000Z"}');
		expect(canonicalJson({ at: d1 })).not.toBe(canonicalJson({ at: d2 }));

		expect(canonicalJson({ a: 1, fn: () => 1, sym: Symbol("x") })).toBe('{"a":1}');
	});
});
