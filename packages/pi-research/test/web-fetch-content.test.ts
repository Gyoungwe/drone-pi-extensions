import dns from "node:dns";
import {
	assertPublicUrl,
	FAKE_IP_CIDR,
	ipInCidr,
	isPublicIp,
	parseCidr,
} from "@gyoungwe/node-runtime/url-guard";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchContent } from "../src/web/fetch-content.js";
import { htmlToText } from "../src/web/html-to-text.js";
import { loopback } from "./loopback.js";

/**
 * Every private target below is refused before any connection: literal addresses fail the guard
 * and private host names resolve through a stubbed lookup. Only the loopback test server is
 * reached, and only when a test allows 127.0.0.0/8 explicitly.
 */

const LOOPBACK = [parseCidr("127.0.0.0/8")];

function stubDns(resolver: (hostname: string) => { address: string; family: number }[] | undefined) {
	return vi.spyOn(dns.promises, "lookup").mockImplementation((async (hostname: string) => {
		const result = resolver(hostname);
		if (!result) throw new Error(`ENOTFOUND ${hostname}`);
		return result;
	}) as unknown as typeof dns.promises.lookup);
}

describe("SSRF guard", () => {
	afterEach(() => vi.restoreAllMocks());

	it("passes public addresses and blocks private, loopback, link-local and reserved ones", () => {
		for (const ip of [
			"1.2.3.4",
			"8.8.8.8",
			"2606:4700:4700::1111",
			"::ffff:102:304",
			"64:ff9b::102:304",
			"::102:304",
			"2002:102:304::1",
			"2001:0:102:304::fefd:fcfb",
		])
			expect(isPublicIp(ip), ip).toBe(true);
		for (const ip of [
			"10.0.0.1",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"127.0.0.1",
			"169.254.169.254",
			"100.64.0.1",
			"224.0.0.1",
			"0.0.0.0",
			"::1",
			"::",
			"fe80::1",
			"fd00::1",
			"ff02::1",
			"::ffff:7f00:1",
			"64:ff9b::7f00:1",
			"64:ff9b::127.0.0.1",
			"::7f00:1",
			"64:ff9b:1::a00:1",
			"2002:7f00:1::1",
			"2002:a9fe:a9fe::",
			"2001:0:4136:e378:8000:63bf:f5ff:fffe",
			"2001:0:a00:1::fefd:fcfb",
			"not-an-ip",
		])
			expect(isPublicIp(ip), ip).toBe(false);
	});

	it("matches CIDR ranges, including the fake-ip proxy range in hex v4-mapped form", () => {
		expect(ipInCidr("10.1.2.3", parseCidr("10.0.0.0/8"))).toBe(true);
		expect(ipInCidr("::ffff:10.0.0.1", parseCidr("10.0.0.0/8"))).toBe(true);
		expect(ipInCidr("2001:4860::1", parseCidr("10.0.0.0/8"))).toBe(false);
		expect(ipInCidr("::ffff:0:c612:2d", FAKE_IP_CIDR)).toBe(true);
		expect(ipInCidr("198.20.0.1", FAKE_IP_CIDR)).toBe(false);
		expect(() => parseCidr("10.0.0.0/33")).toThrow(/Invalid/);
		expect(() => parseCidr("::1/64")).toThrow(/Invalid/);
	});
});

describe("assertPublicUrl", () => {
	afterEach(() => vi.restoreAllMocks());

	it("refuses other schemes, credentials and private literals without a DNS lookup", async () => {
		const lookup = vi.spyOn(dns.promises, "lookup");
		await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow(/only supports http/);
		await expect(assertPublicUrl("https://user:pass@example.com/")).rejects.toThrow(/credentials/);
		await expect(assertPublicUrl("http://127.0.0.1/x")).rejects.toThrow(/private address/);
		await expect(assertPublicUrl("http://[::1]/x")).rejects.toThrow(/private address/);
		await expect(assertPublicUrl("http://169.254.169.254/latest")).rejects.toThrow(/private address/);
		for (const literal of [
			"http://2130706433/",
			"http://017700000001/",
			"http://0x7f.1/",
			"http://127.1/",
			"http://0.0.0.0/",
			"http://0/",
			"http://[::]/",
			"http://[::ffff:127.0.0.1]/",
			"http://[::ffff:a9fe:a9fe]/",
			"http://[2002:7f00:1::1]/",
		])
			await expect(assertPublicUrl(literal), literal).rejects.toThrow(/private address/);
		expect(lookup).not.toHaveBeenCalled();
	});

	it("blocks a host that resolves to any private address and reports lookup failures", async () => {
		stubDns((host) =>
			host === "metadata.internal"
				? [
						{ address: "1.2.3.4", family: 4 },
						{ address: "10.0.0.2", family: 4 },
					]
				: host === "public.example"
					? [{ address: "1.2.3.4", family: 4 }]
					: undefined,
		);
		await expect(assertPublicUrl("http://metadata.internal/")).rejects.toThrow(/non-public address/);
		await expect(assertPublicUrl("http://public.example/docs")).resolves.toBeInstanceOf(URL);
		await expect(assertPublicUrl("http://missing.example/")).rejects.toThrow(/Could not resolve/);
	});
});

describe("htmlToText", () => {
	it("keeps the main region as markdown and strips page chrome", () => {
		const main = `<h1>Docs</h1><p>Real <a href="https://e.com">link</a></p><pre><code>a = 1;</code></pre><ul><li>One</li><li>Two</li></ul><p>${"substantial content. ".repeat(10)}</p>`;
		const text = htmlToText(
			`<html><head><style>x{}</style></head><body><nav>Menu</nav><script>alert(1)</script><main>${main}</main><footer>Links</footer></body></html>`,
		);
		expect(text).toContain("# Docs");
		expect(text).toContain("[link](https://e.com)");
		expect(text).toContain("```\na = 1;\n```");
		expect(text).toContain("- One\n- Two");
		expect(text).not.toMatch(/Menu|Links|alert/);
	});

	it("falls back to the whole page for an empty SPA shell and decodes entities", () => {
		expect(
			htmlToText('<body><main id="root"></main><p>fallback &amp; &lt;ok&gt; &#39;x&#39;</p></body>'),
		).toBe("fallback & <ok> 'x'");
	});
});

const PAGE =
	"<html><body><nav>Menu</nav><article><h1>Title</h1><p>Body text here</p></article></body></html>";
type Reply = [status: number, headers: Record<string, string>, body?: string];
const ROUTES: Record<string, Reply> = {
	"/page": [200, { "content-type": "text/html; charset=utf-8" }, PAGE],
	"/hop": [302, { location: "/page" }],
	"/to-metadata": [302, { location: "http://169.254.169.254/latest/meta-data" }],
	"/to-private-name": [307, { location: "http://intranet.example/" }],
	"/loop": [301, { location: "/loop" }],
	"/no-location": [302, {}],
	"/pdf": [200, { "content-type": "application/pdf" }, "%PDF"],
	"/long": [200, { "content-type": "text/plain" }, "x".repeat(5000)],
	"/big": [200, { "content-type": "text/plain" }, "y".repeat(3 * 1024 * 1024)],
};

/** A loopback server that answers from ROUTES and records every path it served. */
function startServer(hits: string[]) {
	return loopback((request, response) => {
		hits.push(request.url ?? "");
		const [status, headers, body] = ROUTES[request.url ?? ""] ?? [
			404,
			{ "content-type": "text/plain" },
			"nope",
		];
		response.writeHead(status, headers).end(body);
	});
}

describe("fetch_content against a local HTTP server", () => {
	let server: Awaited<ReturnType<typeof loopback>>;
	let origin: string;
	const hits: string[] = [];

	beforeAll(async () => {
		server = await startServer(hits);
		origin = server.url;
	});
	afterAll(() => server.close());
	afterEach(() => vi.restoreAllMocks());

	const get = (path: string, maxChars?: number) =>
		fetchContent({ url: `${origin}${path}`, maxChars }, undefined, LOOPBACK);

	it("refuses the loopback server unless the range is allowed", async () => {
		const before = hits.length;
		await expect(fetchContent({ url: `${origin}/page` }, undefined, [FAKE_IP_CIDR])).rejects.toThrow(
			/private address 127\.0\.0\.1/,
		);
		expect(hits.length).toBe(before);
	});

	it("follows a redirect and returns the readable text", async () => {
		const result = await get("/hop");
		expect(result.content[0].text).toBe("# Title\nBody text here");
		expect(result.details).toMatchObject({
			url: `${origin}/hop`,
			finalUrl: `${origin}/page`,
			status: 200,
			truncated: false,
		});
	});

	it("stops a redirect that lands on a link-local or privately resolved address", async () => {
		await expect(get("/to-metadata")).rejects.toThrow(/private address 169\.254\.169\.254/);
		stubDns(() => [{ address: "192.168.1.10", family: 4 }]);
		await expect(get("/to-private-name")).rejects.toThrow(
			/intranet\.example resolves to a non-public address/,
		);
	});

	it("rejects redirect loops, a redirect without Location and non-2xx answers", async () => {
		await expect(get("/loop")).rejects.toThrow(/too many redirects/);
		await expect(get("/no-location")).rejects.toThrow(/redirect without Location/);
		await expect(get("/missing")).rejects.toThrow(/HTTP 404/);
	});

	it("does not decode binary content and truncates long text", async () => {
		const pdf = await get("/pdf");
		expect(pdf.content[0].text).toContain("binary content: application/pdf");
		expect(pdf.details).toMatchObject({ fetchedBytes: 4, bytes: 0 });
		const long = await get("/long", 1000);
		expect(long.content[0].text).toContain("[truncated: 1000 of 5000 characters]");
		expect(long.details.truncated).toBe(true);
		const big = await get("/big", 200_000);
		expect(big.details).toMatchObject({ fetchedBytes: 2 * 1024 * 1024, truncated: true });
	});

	it("reports a user abort", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(fetchContent({ url: `${origin}/page` }, controller.signal, LOOPBACK)).rejects.toThrow(
			/aborted by user/,
		);
	});
});

describe("fetch_content against DNS rebinding", () => {
	let server: Awaited<ReturnType<typeof loopback>>;
	const hits: string[] = [];

	beforeAll(async () => {
		server = await startServer(hits);
	});
	afterAll(() => server.close());
	afterEach(() => vi.restoreAllMocks());

	it("checks the address it connects to, so a host that rebinds to loopback after the check is refused", async () => {
		stubDns(() => [{ address: "93.184.216.34", family: 4 }]);
		// The connection-time lookup answers differently from the pre-check: DNS rebinding.
		vi.spyOn(dns, "lookup").mockImplementation(((_host: string, options: unknown, callback: unknown) => {
			const done = (typeof options === "function" ? options : callback) as (...args: unknown[]) => void;
			const all = typeof options === "object" && options !== null && "all" in options && options.all;
			if (all) done(null, [{ address: "127.0.0.1", family: 4 }]);
			else done(null, "127.0.0.1", 4);
		}) as unknown as typeof dns.lookup);
		const before = hits.length;
		const port = new URL(server.url).port;
		await expect(
			fetchContent({ url: `http://rebind.example:${port}/page` }, undefined, [FAKE_IP_CIDR]),
		).rejects.toThrow(/non-public address 127\.0\.0\.1/);
		expect(hits.length).toBe(before);
	});
});
