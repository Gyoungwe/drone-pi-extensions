import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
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
import { openMemoryLayer } from "../src/memory/store.ts";
import { makeStatusTool } from "../src/tools/status.ts";
import { branded, memoryHost } from "./memory-helpers.mjs";

async function runBeforeAgentStart(host, systemPrompt = "Base system prompt") {
	const sections = {};
	for (const handler of host.handlers.get("before_agent_start") ?? []) {
		const res = await handler(
			{
				type: "before_agent_start",
				get systemPrompt() {
					const extras = Object.values(sections);
					return extras.length ? `${systemPrompt}\n\n${extras.join("\n\n")}` : systemPrompt;
				},
				systemPromptOptions: { sections },
			},
			host.ctx,
		);
		expect(res?.systemPrompt).toBeUndefined();
	}
	const extras = Object.values(sections);
	return extras.length ? `${systemPrompt}\n\n${extras.join("\n\n")}` : systemPrompt;
}

test("pi-core set_status (defaultActive: false) and workbench_status (deferred) stay out of default active tools", async () => {
	const status = makeStatusTool();
	expect(status.defaultActive).toBe(false);
	expect(status.exposure).toBe("direct");

	const h = await memoryHost();
	piCoreReadOnly(h.pi);
	await h.start();
	expect(h.tools.get("set_status")?.defaultActive).toBe(false);
	expect(h.tools.get("workbench_status")?.exposure).toBe("deferred");
	expect(h.tools.get("workbench_status")?.namespace?.name).toBe("pi-core");

	const settings = SettingsManager.inMemory({});
	const loader = new DefaultResourceLoader({
		cwd: h.project,
		agentDir: h.agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: [piCore, piCoreReadOnly],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: h.project,
		agentDir: h.agentDir,
		resourceLoader: loader,
		settingsManager: settings,
		sessionManager: SessionManager.inMemory(),
	});
	try {
		const all = session.getAllTools().map((t) => t.name);
		const active = session.getActiveToolNames();
		expect(all).toContain("set_status");
		expect(all).toContain("workbench_status");
		expect(active).not.toContain("set_status");
		expect(active).not.toContain("workbench_status");
	} finally {
		session.dispose();
	}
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
	piCoreReadOnly(h.pi);
	await h.start();
	const combinedPrompt = await runBeforeAgentStart(h, "System base");
	expect(combinedPrompt).toContain(DURABLE_MEMORY_MARKER);
	expect(combinedPrompt).toContain("Always run FastQC before trimming.");
	expect(combinedPrompt.split(DURABLE_MEMORY_MARKER).length - 1).toBe(1);

	const hostMarked = `System base\n\n${DURABLE_MEMORY_MARKER}\nHost memory`;
	expect(await runBeforeAgentStart(h, hostMarked)).toBe(hostMarked);

	const hostHeading = "System base\n\n## Durable Memory (1 entry)\nHost memory";
	expect(hasDurableMemorySection(hostHeading)).toBe(false);
	expect(await runBeforeAgentStart(h, hostHeading)).toContain(DURABLE_MEMORY_MARKER);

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

	const hostChineseHeading =
		"System base\n\n# 长期记忆（已完整加载，直接使用，无需再逐条调用工具读取）\n## 本项目记忆\n- **QC**";
	expect(hasDurableMemorySection(hostChineseHeading)).toBe(false);
	expect(hasDurableMemorySection("# 长期记忆（已完整加载）\n- item")).toBe(false);
	expect(hasDurableMemorySection("Inline mention of # 长期记忆 inside prose")).toBe(false);
	expect(await runBeforeAgentStart(h, hostChineseHeading)).toContain(DURABLE_MEMORY_MARKER);
});

test("memoryBulkPrompt enforces project/global off access and isolates cross-bot global memories", async () => {
	const h = await memoryHost();
	saveMemoryAsUser(
		{ layer: "project", projectPath: h.project },
		{ type: "project", name: "Secret Project", body: "Project secret payload" },
	);
	saveMemoryAsUser(
		{ layer: "global" },
		{ type: "user", name: "User Global", body: "Shared user preference" },
	);
	const globalStore = openMemoryLayer({ layer: "global" });
	globalStore.save(null, { type: "user", name: "Legacy Authorless", body: "Visible to all bots" });
	globalStore.save("bot:analysis", { type: "feedback", name: "Analysis Own", body: "Analysis private note" });
	globalStore.save("bot:literature", {
		type: "feedback",
		name: "Lit Private",
		body: "Literature private secret",
	});

	const allOff = memoryBulkPrompt(h.project, null, {
		v: 1,
		author: "bot:review",
		access: { project: "off", global: "off" },
	});
	expect(allOff).toBe("");

	const globalOnly = memoryBulkPrompt(h.project, null, {
		v: 1,
		author: "bot:analysis",
		access: { project: "off", global: "read" },
	});
	expect(globalOnly).not.toContain("Project secret payload");
	expect(globalOnly).toContain("Shared user preference");
	expect(globalOnly).toContain("Visible to all bots");
	expect(globalOnly).toContain("Analysis private note");
	expect(globalOnly).not.toContain("Literature private secret");
});
