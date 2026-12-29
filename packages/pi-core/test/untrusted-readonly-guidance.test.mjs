import { describe, expect, it } from "vitest";
import piCoreReadOnly from "../src/index.readonly.ts";
import { makeMemorySaveTool } from "../src/memory/tool.ts";
import { memoryHost } from "./memory-helpers.mjs";

async function untrustedHost() {
	const h = await memoryHost({ trusted: false });
	piCoreReadOnly(h.pi);
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	return h;
}

describe("untrusted workspace structured guidance for read-only tools", () => {
	it("returns structured untrusted guidance for memory_save read/list/by_source", async () => {
		const h = await untrustedHost();

		const listed = await h.call("memory_save", { action: "list" });
		expect(listed.details.untrustedWorkspace).toBe(true);
		expect(listed.details.code).toBe("WORKSPACE_UNTRUSTED");
		expect(listed.details.entries).toEqual([]);
		expect(listed.content[0].text).toContain("untrusted");

		const readRes = await h.call("memory_save", { action: "read", file: "project_demo.md" });
		expect(readRes.details.untrustedWorkspace).toBe(true);
		expect(readRes.details.code).toBe("WORKSPACE_UNTRUSTED");
		expect(readRes.details.entry).toBeNull();

		const bySource = await h.call("memory_save", { action: "by_source", sourceRef: "doi:10.1000/test" });
		expect(bySource.details.untrustedWorkspace).toBe(true);
		expect(bySource.details.code).toBe("WORKSPACE_UNTRUSTED");
		expect(bySource.details.matches).toEqual([]);
	});

	it("includes structured untrusted guidance in workbench_status when workspace is untrusted", async () => {
		const h = await untrustedHost();
		const status = await h.call("workbench_status", {});
		expect(status.details.untrustedWorkspace).toBe(true);
		expect(status.details.code).toBe("WORKSPACE_UNTRUSTED");
		expect(typeof status.details.guidance).toBe("string");
	});
});
