import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { splitFrontmatterBlock } from "../src/frontmatter.js";
import { parseYamlFrontmatter } from "../src/frontmatter-yaml.js";
import { assertSafeHttpsUrl, followRedirects, parseHttpsUrl } from "../src/https-download.js";
import { parseJson, parseJsonObject, stripBom } from "../src/json-guard.js";
import { JsonStore, JsonStoreCorruptedError } from "../src/json-store.js";
import { canonicalWorkspaceId, isRealDirectory, selectNativeStateRoot } from "../src/path-safety.js";
import { REDACTED, redactRecall, redactSecrets, scrubText } from "../src/scrub-secrets.js";
import {
	isZeroTarBlock,
	nextTarBlockOffset,
	readTarNumber,
	readTarString,
	TAR_BLOCK_SIZE,
	verifyTarHeaderChecksum,
} from "../src/tar-ustar.js";
import { FAKE_IP_CIDR, isAllowedIp, isPrivateOrReservedIp, isPublicIp } from "../src/url-guard.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("scrub-secrets", () => {
	it("redacts tokens, flags, headers, URL credentials, and PEM keys", () => {
		const input =
			"OPENAI_API_KEY=sk-testsecret123456 --api_key val123 https://u:pass@example.com/x ghp_1234567890abcdef";
		const out = redactSecrets(input, undefined, REDACTED, { highEntropy: false });
		expect(out).not.toContain("sk-testsecret123456");
		expect(out).not.toContain("val123");
		expect(out).not.toContain("pass@");
		expect(out).not.toContain("ghp_1234567890abcdef");
		expect(out).toContain(REDACTED);
		expect(scrubText("Authorization: Bearer tok_secret_999\u0000\nnext", 40)).not.toContain("tok_secret_999");
		expect(redactRecall("https://alice:pw@example.com/p?token=abc#frag")).toBe("https://example.com/p");
		const edge = redactSecrets(
			'Authorization: BEARER upper_tok_123 {"password":"abc\\"leaked_tail"} -token single_dash_tok cookie=sess99',
			undefined,
			REDACTED,
			{ highEntropy: false },
		);
		expect(edge).not.toContain("upper_tok_123");
		expect(edge).not.toContain("leaked_tail");
		expect(edge).not.toContain("single_dash_tok");
		expect(edge).not.toContain("sess99");
	});

	it("redacts quoted prefixed credential keys in JSON and key=value forms without harming non-sensitive fields", () => {
		const secretsPayload = [
			'{"DB_PASSWORD":"fixture-password","CUSTOM_API_KEY":"secret123","MY_API_KEY":"sk-test-12345"}',
			'{"SMTP_TOKEN":"tok_abc","AWS_ACCESS_KEY":"access999","APP_PRIVATE_KEY":"priv888","SVC_CREDENTIAL":"cred777"}',
			`{'db_passwd':'single_pass',"AUTH_SECRET"="eq_secret_val","RAW_TOKEN"=raw_tok_val}`,
		].join("\n");
		const scrubbed = redactSecrets(secretsPayload, undefined, REDACTED, { highEntropy: false });
		for (const leaked of [
			"fixture-password",
			"secret123",
			"sk-test-12345",
			"tok_abc",
			"access999",
			"priv888",
			"cred777",
			"single_pass",
			"eq_secret_val",
			"raw_tok_val",
		]) {
			expect(scrubbed).not.toContain(leaked);
		}
		expect(scrubbed).toContain('"DB_PASSWORD":[REDACTED]');
		expect(scrubbed).toContain('"MY_API_KEY":[REDACTED]');

		const benign =
			'{"passwordPolicy":"strict","tokenCount":42,"maxTokens":4096,"secretCount":0,"hasPassword":true,"publicKey":"ssh-rsa-pub"}';
		expect(redactSecrets(benign, undefined, REDACTED, { highEntropy: false })).toBe(benign);
	});
});

describe("scrub-secrets synced Drone rules", () => {
	it("redacts escaped JSON, Google tokens, PASS_KEY_NAME, PEM tails, and runs linearly on 100KB input", () => {
		const payload = [
			'{\\"api_key\\":\\"escaped_secret_123\\\\\\"tail\\"}',
			"google_oauth=ya29.a0AfH6SMC_token_value_1234567890 refresh=1//0g_refresh_token_secret_999",
			"pk-liveSecretToken12345 rk-restrictedSecret12345",
			"smtp_pass: mySmtpSecret99",
			"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\n-----END PRIVATE KEY-----",
		].join("\n");
		const scrubbed = redactSecrets(payload, undefined, REDACTED, { highEntropy: false });
		for (const leaked of [
			"escaped_secret_123",
			"a0AfH6SMC_token_value_1234567890",
			"0g_refresh_token_secret_999",
			"liveSecretToken12345",
			"restrictedSecret12345",
			"mySmtpSecret99",
			"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
		]) {
			expect(scrubbed).not.toContain(leaked);
		}
		expect(scrubbed).toContain("smtp_pass: [REDACTED]");

		const large = `${"A".repeat(100_000)}\n-----END PRIVATE KEY-----`;
		const start = performance.now();
		const largeOut = redactSecrets(large, undefined, REDACTED, { highEntropy: false });
		expect(performance.now() - start).toBeLessThan(500);
		expect(largeOut).toBe(REDACTED);
	});

	it("redacts double- and single-quoted Bearer and Authorization header values including mixed case and spaces", () => {
		const quoted = [
			'Authorization: Bearer "tok_double_quoted_123"',
			"Authorization: Bearer 'tok_single_quoted_456'",
			'Authorization: "raw_double_quoted_789"',
			"Authorization: 'raw_single_quoted_012'",
			'bEaReR "mixed_case_tok 345"',
			"aUtHoRiZaTiOn: Token 'scheme_tok_678'",
		].join("\n");
		const scrubbed = redactSecrets(quoted, undefined, REDACTED, { highEntropy: false });
		for (const leaked of [
			"tok_double_quoted_123",
			"tok_single_quoted_456",
			"raw_double_quoted_789",
			"raw_single_quoted_012",
			"mixed_case_tok",
			"345",
			"scheme_tok_678",
		]) {
			expect(scrubbed).not.toContain(leaked);
		}
		expect(scrubbed).toContain("Bearer [REDACTED]");
		expect(scrubbed).toContain("aUtHoRiZaTiOn: Token [REDACTED]");
	});
});

describe("url-guard and https-download", () => {
	it("blocks RFC 5737 TEST-NET, CGNAT, and TUN Fake-IP unless explicitly allowed", () => {
		expect(isPublicIp("198.18.0.1")).toBe(false);
		expect(isAllowedIp("198.18.0.1", [FAKE_IP_CIDR])).toBe(true);
		expect(isPrivateOrReservedIp("198.51.100.5")).toBe(true);
		expect(isPrivateOrReservedIp("203.0.113.9")).toBe(true);
		expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
		expect(() => assertSafeHttpsUrl("http://example.com")).toThrow(/https/i);
		expect(() => assertSafeHttpsUrl("https://127.0.0.1/secret")).toThrow(/private|loopback/i);
		expect(parseHttpsUrl("https://example.com/file.tgz").hostname).toBe("example.com");
	});

	it("follows redirects and strips sensitive headers across origins", async () => {
		const seen: Array<{ url: string; auth?: string }> = [];
		const { response, url } = await followRedirects(new URL("https://a.example/start"), {
			headers: { authorization: "Bearer secret", "user-agent": "test" },
			fetcher: async (href, init) => {
				seen.push({ url: href, auth: init.headers.authorization });
				if (href.includes("a.example")) {
					return {
						ok: false,
						status: 302,
						headers: new Headers({ location: "https://b.example/final" }),
					};
				}
				return { ok: true, status: 200, headers: new Headers() };
			},
		});
		expect(response.ok).toBe(true);
		expect(url.href).toBe("https://b.example/final");
		expect(seen[0]?.auth).toBe("Bearer secret");
		expect(seen[1]?.auth).toBeUndefined();
	});

	it("never re-attaches sensitive headers after a->b->a bounce and blocks https->http downgrade", async () => {
		const seen: Array<{ url: string; auth?: string }> = [];
		const { url } = await followRedirects(new URL("https://a.example/start"), {
			headers: { authorization: "Bearer topsecret" },
			fetcher: async (href, init) => {
				seen.push({ url: href, auth: init.headers.authorization });
				if (href.endsWith("/start")) {
					return { ok: false, status: 302, headers: new Headers({ location: "https://b.example/bounce" }) };
				}
				if (href.endsWith("/bounce")) {
					return { ok: false, status: 302, headers: new Headers({ location: "https://a.example/final" }) };
				}
				return { ok: true, status: 200, headers: new Headers() };
			},
		});
		expect(url.href).toBe("https://a.example/final");
		expect(seen.map((s) => s.auth)).toEqual(["Bearer topsecret", undefined, undefined]);
		await expect(
			followRedirects(new URL("https://a.example/start"), {
				headers: {},
				validateRedirect: (loc, base) => new URL(loc, base),
				fetcher: async () => ({
					ok: false,
					status: 302,
					headers: new Headers({ location: "http://a.example/plain" }),
				}),
			}),
		).rejects.toThrow(/downgrade/i);
	});
});

describe("json-guard, json-store, and tar-ustar", () => {
	it("strips UTF-8 BOM and parses objects safely", () => {
		expect(stripBom("\uFEFFhello")).toBe("hello");
		expect(parseJson("\uFEFF[1,2]")).toEqual([1, 2]);
		expect(parseJsonObject('\uFEFF{"ok":true}')).toEqual({ ok: true });
		expect(() => parseJsonObject("[]", "cfg")).toThrow(/cfg must be an object/);
	});

	it("persists and guards corrupted JSON in JsonStore", async () => {
		const dir = makeTempDir("node-rt-store-");
		const file = join(dir, "state.json");
		const store = new JsonStore<{ count: number }>({
			path: file,
			storageId: "test-store",
			defaultValue: () => ({ count: 0 }),
			onWarn: () => undefined,
		});
		expect(await store.read()).toEqual({ count: 0 });
		await store.update((draft) => {
			draft.count += 2;
		});
		expect(await store.readStrict()).toEqual({ count: 2 });
		writeFileSync(file, "{bad-json", "utf8");
		await expect(store.readStrict()).rejects.toBeInstanceOf(JsonStoreCorruptedError);
		expect(await store.read()).toEqual({ count: 0 });
	});

	it("parses USTAR headers and checksums", () => {
		const header = Buffer.alloc(TAR_BLOCK_SIZE);
		expect(isZeroTarBlock(header, 0)).toBe(true);
		header.write("file.txt", 0, "utf8");
		header.write("00000000010\0", 124, "utf8");
		header.fill(32, 148, 156);
		const checksum = header.reduce((sum, byte) => sum + byte, 0);
		header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
		expect(readTarString(header, 0, 100)).toBe("file.txt");
		expect(readTarNumber(header, 124, 12)).toBe(8);
		expect(verifyTarHeaderChecksum(header)).toBe(true);
		expect(nextTarBlockOffset(512, 10)).toBe(1024);
	});
});

describe("path-safety native root and yaml frontmatter", () => {
	it("selects legacy root with migrateTo when project dir is absent", async () => {
		const ws = makeTempDir("node-rt-root-");
		const projectDir = join(ws, ".pi", "pi-test");
		const legacyDir = join(ws, "runs", ".drone-test");
		mkdirSync(legacyDir, { recursive: true });
		expect(await isRealDirectory(legacyDir)).toBe(true);
		const selected = await selectNativeStateRoot({
			projectDir,
			legacyDir,
			label: "Test state path",
			checkParents: true,
		});
		expect(selected).toEqual({ root: legacyDir, explicit: false, migrateTo: projectDir });
		expect(canonicalWorkspaceId("/Users/Test")).toBe(
			process.platform === "darwin" || process.platform === "win32" ? "/users/test" : "/Users/Test",
		);
	});

	it("parses YAML frontmatter with nested metadata", () => {
		const parsed = parseYamlFrontmatter(
			'---\nname: "demo-skill"\ndescription: A test skill\nmetadata:\n  license: MIT\n---\n# Body\n',
		);
		expect(parsed.hasFrontmatter).toBe(true);
		expect(parsed.frontmatter).toEqual({
			name: "demo-skill",
			description: "A test skill",
			metadata: { license: "MIT" },
		});
		expect(parsed.body).toBe("# Body");

		const withBomAndQuadDash = "\uFEFF---\ntitle: Demo\nnote: |\n----\nstill frontmatter\n---\n# Real Body\n";
		const split = splitFrontmatterBlock(withBomAndQuadDash);
		expect(split.hasFrontmatter).toBe(true);
		expect(split.frontmatter).toContain("----\nstill frontmatter");
		expect(split.body).toBe("# Real Body");
	});
});
