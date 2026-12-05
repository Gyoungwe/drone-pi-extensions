import { expect, test } from "vitest";
import piCoreReadOnly from "../src/index.readonly.ts";
import piCore from "../src/index.ts";
import { saveMemoryAsUser } from "../src/lib.ts";
import {
	DURABLE_MEMORY_MARKER,
	hasDurableMemorySection,
	memoryBulkPrompt,
	memoryIndexPrompt,
} from "../src/memory/prompt.ts";
import { makeStatusTool } from "../src/tools/status.ts";
import { branded, memoryHost } from "./memory-helpers.mjs";

async function runBeforeAgentStart(host, systemPrompt = "Base system prompt") {
	let current = systemPrompt;
	for (const handler of host.handlers.get("before_agent_start") ?? []) {
		const res = await handler({ type: "before_agent_start", systemPrompt: current }, host.ctx);
		if (res?.systemPrompt) current = res.systemPrompt;
	}
	return current;
}

test("pi-core set_status registers with defaultActive: false while keeping direct exposure", async () => {
	const status = makeStatusTool();
	expect(status.defaultActive).toBe(false);
	expect(status.exposure).toBe("direct");

	const h = await memoryHost();
	piCoreReadOnly(h.pi);
	await h.start();
	expect(h.tools.get("set_status")?.defaultActive).toBe(false);
});

test("memoryBulkPrompt renders full project and global bodies with metadata and access filtering", async () => {
	const h = await memoryHost();
	saveMemoryAsUser(
		{ layer: "project", projectPath: h.project },
		{
			type: "project",
			name: "Genome build",
			description: "Reference assembly",
			body: "Always align reads against GRCh38.p14 primary assembly.",
			claim: "fact",
			sources: [{ kind: "note", ref: "methods-v2", label: "Pipeline spec" }],
		},
	);
	saveMemoryAsUser(
		{ layer: "global" },
		{
			type: "user",
			name: "Plot style",
			description: "Figure aesthetics",
			body: "Use colorblind-safe Okabe-Ito palette.",
		},
	);

	const bulk = memoryBulkPrompt(h.project, null, null);
	expect(bulk).toContain(DURABLE_MEMORY_MARKER);
	expect(bulk).toContain("## Durable Memory (2 entries)");
	expect(bulk).toContain("### Project memory");
	expect(bulk).toContain("Always align reads against GRCh38.p14 primary assembly.");
	expect(bulk).toContain("Sources: note:methods-v2 (Pipeline spec)");
	expect(bulk).toContain("### Global memory");
	expect(bulk).toContain("Use colorblind-safe Okabe-Ito palette.");

	const projectOnly = memoryBulkPrompt(h.project, null, {
		v: 1,
		author: "bot:analysis",
		access: { project: "read", global: "off" },
	});
	expect(projectOnly).toContain("Genome build");
	expect(projectOnly).not.toContain("Plot style");
	expect(memoryIndexPrompt(h.project, null, null)).toContain("Genome build");
});

test("memoryBulkPrompt truncates cleanly with remaining count and returns empty when no entries exist", async () => {
	const h = await memoryHost();
	expect(memoryBulkPrompt(h.project, null, null)).toBe("");

	for (let i = 1; i <= 5; i += 1) {
		saveMemoryAsUser(
			{ layer: "project", projectPath: h.project },
			{ type: "project", name: `Note ${i}`, body: `Payload ${i}: ${"x".repeat(220)}` },
		);
	}
	const clipped = memoryBulkPrompt(h.project, null, null, { maxChars: 600 });
	expect(clipped).toContain(DURABLE_MEMORY_MARKER);
	expect(clipped).toMatch(/… \d+ more memory (?:entry|entries) omitted \(budget 600 chars\)\./);
});

test("before_agent_start injects bulk memory in full & readonly entries without duplicating", async () => {
	const h = await memoryHost();
	h.pi.registerCommand = () => undefined;
	h.pi.sendMessage = () => undefined;
	h.pi.sendUserMessage = () => undefined;
	saveMemoryAsUser(
		{ layer: "project", projectPath: h.project },
		{ type: "feedback", name: "QC rule", body: "Always run FastQC before trimming." },
	);

	piCore(h.pi);
	await h.start();
	const mainPrompt = await runBeforeAgentStart(h, "System base");
	expect(mainPrompt).toContain(DURABLE_MEMORY_MARKER);
	expect(mainPrompt).toContain("Always run FastQC before trimming.");

	piCoreReadOnly(h.pi);
	await h.start();
	const combinedPrompt = await runBeforeAgentStart(h, "System base");
	expect(combinedPrompt.split(DURABLE_MEMORY_MARKER).length - 1).toBe(1);

	const hostMarked = `System base\n\n${DURABLE_MEMORY_MARKER}\nHost memory`;
	expect(await runBeforeAgentStart(h, hostMarked)).toBe(hostMarked);

	const hostHeading = "System base\n\n## Durable Memory (1 entry)\nHost memory";
	expect(hasDurableMemorySection(hostHeading)).toBe(true);
	expect(await runBeforeAgentStart(h, hostHeading)).toBe(hostHeading);

	const childHost = await memoryHost();
	piCoreReadOnly(childHost.pi);
	await childHost.start();
	saveMemoryAsUser(
		{ layer: "project", projectPath: childHost.project },
		{ type: "project", name: "Child note", body: "Visible to child bot." },
	);
	childHost.answer(branded("bot:analysis", { access: { project: "read", global: "off" } }));
	const childPrompt = await runBeforeAgentStart(childHost, "Child base");
	expect(childPrompt).toContain("Visible to child bot.");
});
