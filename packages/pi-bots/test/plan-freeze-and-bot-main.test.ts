import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { afterEach, expect, it } from "vitest";
import { isWriteToolName } from "../src/definition.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { buildEventFreezeBridge, PLAN_FREEZE_EVENT_TOPIC } from "../src/swarm/tool-auth.js";
import { createFakeHost } from "./fake-host.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const SAMPLE_CARD = {
	cardId: "card-1",
	studyId: "study-1",
	domain: "scrna" as const,
	parameters: [
		{
			name: "resolution",
			paperValue: 0.8,
			selectedValue: 0.8,
			diffReasonCode: "match" as const,
			excerpt: { sourcePath: "papers/demo.pdf", page: 1 },
		},
	],
};

it("removes retired ghost tool names from WRITE_TOOL_NAMES", () => {
	const retired = [
		"knowledge_tidy_plan",
		"research_archive_explainer",
		"research_archive_topic",
		"research_delegate_knowledge",
		"research_maintain_knowledge",
		"research_propose_wiki_update",
		"research_update_topic",
	];
	for (const toolName of retired) {
		expect(isWriteToolName(toolName)).toBe(false);
	}
	expect(isWriteToolName("knowledge_wiki")).toBe(true);
	expect(isWriteToolName("write")).toBe(true);
});

it("fails closed when no listener claims pi-bots:plan.freeze/v1 instead of fabricating a fake path", async () => {
	const pi = {
		events: {
			emit: () => undefined,
			on: () => () => undefined,
		},
	} as unknown as ExtensionAPI;
	const bridge = buildEventFreezeBridge(pi);
	await expect(
		bridge(SAMPLE_CARD, { planId: "plan-1", ticketId: "T1", approvedBy: "owner" }),
	).rejects.toThrow(/no listener claimed/i);
});

it("returns the real persisted plan metadata when a listener claims pi-bots:plan.freeze/v1", async () => {
	const digest = sha256Hex("real-frozen-plan");
	const pi = {
		events: {
			emit: (topic: string, payload: Record<string, unknown>) => {
				if (topic === PLAN_FREEZE_EVENT_TOPIC && typeof payload.reply === "function") {
					payload.reply(
						Promise.resolve({
							ok: true,
							planId: "plan-1",
							planPath: "/tmp/workspace/.pi/plans/study-1/card-1.frozen.json",
							planSha256: digest,
							plan: { studyId: "study-1" },
						}),
					);
				}
			},
			on: () => () => undefined,
		},
	} as unknown as ExtensionAPI;
	const bridge = buildEventFreezeBridge(pi);
	const res = await bridge(SAMPLE_CARD, { planId: "plan-1", ticketId: "T1", approvedBy: "owner" });
	expect(res.planPath).toBe("/tmp/workspace/.pi/plans/study-1/card-1.frozen.json");
	expect(res.planSha256).toBe(digest);
});

it("preserves core harness tools (e.g. drone_calendar, capability_load, deliver_files) on /bot use main", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-bots-main-cmd-"));
	tempDirs.push(root);
	const bundledDir = join(root, "bundled");
	const projectDir = join(root, "project");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(bundledDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(join(bundledDir, "main.md"), "---\nid: main\nname: Main\ntools: read, write\n---\nMain bot.");
	writeFileSync(join(bundledDir, "lit.md"), "---\nid: literature\nname: Lit\ntools: read\n---\nLit bot.");

	const host = createFakeHost({ cwd: projectDir, sessionId: "sess-main-parity" });
	const allToolNames = [
		"read",
		"write",
		"drone_calendar",
		"capability_load",
		"deliver_files",
		"analysis_run",
	];
	let activeTools = ["read", "write", "drone_calendar", "capability_load", "deliver_files"];
	host.pi.getAllTools = () => allToolNames.map((name) => ({ name }));
	host.pi.getActiveTools = () => [...activeTools];
	host.pi.setActiveTools = (next: string[]) => {
		activeTools = [...next];
	};

	piBots(host.pi);
	await host.emitHook("session_start", {});
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [bundledDir] });
	});

	const botCmd = host.commands.get("bot");
	expect(botCmd).toBeDefined();
	if (!botCmd) throw new Error("missing bot command");
	await botCmd.handler("use main", host.ctx);
	expect(activeTools).toContain("read");
	expect(activeTools).toContain("write");
	expect(activeTools).toContain("drone_calendar");
	expect(activeTools).toContain("capability_load");
	expect(activeTools).toContain("deliver_files");
	expect(activeTools).not.toContain("analysis_run");

	// Switching to a narrow specialist bot and back to main still restores core harness tools.
	await botCmd.handler("use literature", host.ctx);
	expect(activeTools).toEqual(["read"]);
	await botCmd.handler("use main", host.ctx);
	expect(activeTools).toContain("drone_calendar");
	expect(activeTools).toContain("capability_load");
	expect(activeTools).toContain("deliver_files");
});

it("does not leak unauthorized write tools or child-only bot_report when switching /bot use main", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-bots-main-no-leak-"));
	tempDirs.push(root);
	const bundledDir = join(root, "bundled");
	const projectDir = join(root, "project");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(bundledDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(
		join(bundledDir, "main.md"),
		"---\nid: main\nname: Main\ntools: read, write, bot_report\n---\nMain bot.",
	);

	const host = createFakeHost({ cwd: projectDir, sessionId: "sess-main-no-leak" });
	const allToolNames = [
		"read",
		"write",
		"drone_calendar",
		"capability_load",
		"deliver_files",
		"analysis_run",
		"bot_report",
	];
	// Simulate Pi's initial active tool list containing extra write + child-only tools.
	let activeTools = [...allToolNames];
	host.pi.getAllTools = () => allToolNames.map((name) => ({ name }));
	host.pi.getActiveTools = () => [...activeTools];
	host.pi.setActiveTools = (next: string[]) => {
		activeTools = [...next];
	};

	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [bundledDir] });
	});

	const botCmd = host.commands.get("bot");
	if (!botCmd) throw new Error("missing bot command");
	await botCmd.handler("use main", host.ctx);
	expect(activeTools).toContain("drone_calendar");
	expect(activeTools).toContain("capability_load");
	expect(activeTools).toContain("deliver_files");
	expect(activeTools).not.toContain("analysis_run");
	expect(activeTools).not.toContain("bot_report");
});

it("fails closed when pi-bots:plan.freeze/v1 listener returns ok:false or incomplete payload", async () => {
	const rejectingPi = {
		events: {
			emit: (topic: string, payload: Record<string, unknown>) => {
				if (topic === PLAN_FREEZE_EVENT_TOPIC && typeof payload.reply === "function") {
					payload.reply(Promise.resolve({ ok: false, error: "Workspace is untrusted" }));
				}
			},
			on: () => () => undefined,
		},
	} as unknown as ExtensionAPI;
	await expect(
		buildEventFreezeBridge(rejectingPi)(SAMPLE_CARD, { planId: "p1", ticketId: "T1", approvedBy: "owner" }),
	).rejects.toThrow(/Workspace is untrusted/);

	const invalidPi = {
		events: {
			emit: (topic: string, payload: Record<string, unknown>) => {
				if (topic === PLAN_FREEZE_EVENT_TOPIC && typeof payload.reply === "function") {
					payload.reply(Promise.resolve({ ok: true, planPath: "   ", planSha256: "" }));
				}
			},
			on: () => () => undefined,
		},
	} as unknown as ExtensionAPI;
	await expect(
		buildEventFreezeBridge(invalidPi)(SAMPLE_CARD, { planId: "p1", ticketId: "T1", approvedBy: "owner" }),
	).rejects.toThrow(/invalid payload/i);
});

it("strips child-only bot_report when /bot use main has wildcard tools", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-bots-main-wildcard-"));
	tempDirs.push(root);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(root, "agent");
	const bundledDir = join(root, "bundled");
	const projectDir = join(root, "project");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(bundledDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(join(bundledDir, "main.md"), "---\nid: main\nname: Main\ntools: [*]\n---\nMain bot.");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const host = createFakeHost({ cwd: projectDir, sessionId: "sess-main-wildcard" });
		const allToolNames = ["read", "write", "drone_calendar", "analysis_run", "bot_report"];
		let activeTools = [...allToolNames];
		host.pi.getAllTools = () => allToolNames.map((name) => ({ name }));
		host.pi.setActiveTools = (next: string[]) => {
			activeTools = [...next];
		};

		piBots(host.pi);
		await host.emitHook("session_start", {});
		host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
			(p as { reply: (v: unknown) => void }).reply({ dirs: [bundledDir] });
		});

		const botCmd = host.commands.get("bot");
		expect(botCmd).toBeDefined();
		if (!botCmd) throw new Error("missing bot command");
		await botCmd.handler("use main", host.ctx);
		expect(activeTools).toEqual(["read", "write", "drone_calendar", "analysis_run"]);
		expect(activeTools).not.toContain("bot_report");
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});
