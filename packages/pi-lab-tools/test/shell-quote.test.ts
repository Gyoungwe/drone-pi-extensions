import { describe, expect, it } from "vitest";
import { shellQuote as registryShellQuote } from "../src/bio/env-registry.js";
import { shellQuote } from "../src/shell-quote.js";

describe("shellQuote", () => {
	it("always uses POSIX single quotes and escapes embedded single quotes", () => {
		expect(registryShellQuote).toBe(shellQuote);
		expect(shellQuote("")).toBe("''");
		expect(shellQuote("simple")).toBe("'simple'");
		expect(shellQuote("/data/my sheet.fa")).toBe("'/data/my sheet.fa'");
		expect(shellQuote("a'b")).toBe("'a'\\''b'");
		expect(shellQuote("$(id); rm -rf /")).toBe("'$(id); rm -rf /'");
		expect(shellQuote("a`whoami`b")).toBe("'a`whoami`b'");
	});
});
