import { scrubText } from "@gyoungwe/node-runtime/scrub-secrets";
import { expect, test } from "vitest";

test("scrubs credentials before folding and clipping", () => {
	for (const sample of ["API_TOKEN=synthetic", "https://user:synthetic@example.org/path"]) {
		expect(scrubText(sample, 100)).not.toContain("synthetic");
	}
	expect(scrubText(`  a\u0000\n b ${"文".repeat(10000)}`, 7)).toBe("a b 文文…");
});
