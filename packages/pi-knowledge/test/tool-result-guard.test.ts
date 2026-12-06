import { describe, expect, it } from "vitest";
import { guardResearchToolResult } from "../src/core/tool-result-guard.js";

describe("knowledge tool result guard", () => {
	it("guards binary PDFs and structured failures", () => {
		const binary = guardResearchToolResult({
			toolName: "fetch_content",
			content: [{ type: "text", text: "%PDF-1.5\n1 0 obj\nBINARY\u0000" }],
			details: {},
		});
		expect(binary?.isError).toBe(true);
		expect(JSON.stringify(binary)).not.toContain("BINARY");
		expect(
			guardResearchToolResult({
				toolName: "research_archive_source",
				isError: false,
				content: [],
				details: { status: "failed" },
			})?.isError,
		).toBe(true);
	});
});
