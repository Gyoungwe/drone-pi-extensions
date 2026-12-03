import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginProviderInspection, PluginRuntimeContext } from "@gyoungwe/plugin-api/runtime";
import { afterEach, expect, it, vi } from "vitest";
import type { FailureCandidateSink } from "../src/core/failure-candidates.js";
import createDesktopRuntime, { createDesktopFailureCandidateSink } from "../src/desktop/runtime.js";
import { registerEvidenceLoop } from "../src/evidence-loop.js";
import { type ResearchExtensionPorts, registerResearchExtension } from "../src/extension.js";
import type { Context, Tool } from "../src/research-loop-tool.js";

const signal = new AbortController().signal;
const events = { changed: () => undefined };
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

/** pi-knowledge 1.0 ships no managed provider; T736 removes this consumer side. */
async function bridge(state: Exclude<PluginProviderInspection["state"], "available">) {
	const cwd = await mkdtemp(join(tmpdir(), "research-failure-bridge-"));
	cleanup.push(() => rm(cwd, { recursive: true, force: true }));
	const scope = {
		kind: "session" as const,
		sessionId: "session",
		workspaceId: "workspace",
		workspaceDirectory: cwd,
	};
	const consumer = JSON.parse(await readFile(new URL("../plugin.manifest.json", import.meta.url), "utf8"));
	const call = vi.fn(async (name: string, input: unknown) => {
		const request = input as { alias: string; operation: string; input: unknown };
		const requirement = consumer.drone.requires?.[request.alias];
		expect(requirement).toEqual({ service: "knowledge.failure-candidates", version: 1 });
		if (name === "provider.inspect") return { state };
		throw new Error(`No provider for ${request.operation}`);
	});
	const capabilities = { call };
	const runtime = await createDesktopRuntime({
		applicationId: "test",
		resources: [],
		signal,
		capabilities,
		events,
	});
	cleanup.push(() => runtime.dispose());
	const context: PluginRuntimeContext = { scope, signal, capabilities };
	return {
		cwd,
		context,
		call,
		query: () => runtime.operations.queryFailureCandidates.execute({ limit: 2 }, context),
	};
}

function researchSession(cwd: string, failureCandidateSink: FailureCandidateSink) {
	const ctx: Context = { cwd, sessionId: "session" };
	const tools = new Map<string, Omit<Tool, "executionMode">>();
	const listeners = new Map<string, (event: unknown, ctx: Context) => unknown>();
	const pi = {
		registerTool: (tool: Omit<Tool, "executionMode">) => tools.set(tool.name, tool),
		on: (event: string, handler: (event: unknown, ctx: Context) => unknown) => listeners.set(event, handler),
	};
	const ports: ResearchExtensionPorts = {
		workspace: async () => ({ resultsRoot: join(cwd, "results") }),
		resolveProject: async () => "fixture",
		resolveSessionProject: async () => ({ project: "fixture" }),
		describeProject: (value) => value,
		verifyLiteratureReceipt: async () => {
			throw new Error("No literature checks expected");
		},
		sourceStatus: async () => ({}),
		registerTool: (host, tool) => host.registerTool(tool),
		run: async (operation) => operation(),
		breakerBudget: { maxBilledTokens: 5 },
		failureCandidateSink,
	};
	registerResearchExtension(pi, ports);
	registerEvidenceLoop(pi, { failureCandidateSink });
	return {
		async execute(name: string, params: Record<string, unknown>) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`Missing tool ${name}`);
			return tool.execute("tool-event", params, signal, undefined, ctx);
		},
		async event(name: string, input: unknown) {
			const listener = listeners.get(name);
			if (!listener) throw new Error(`Missing research event ${name}`);
			return listener(input, ctx);
		},
	};
}

const start = { action: "start", query: "fixture question" };
const exhausted = {
	message: { role: "assistant", usage: { reported: true, input: 5, output: 0, cacheWrite: 0 } },
};

it.each(["absent", "disabled"] as const)("degrades when the required provider is %s", async (state) => {
	const harness = await bridge(state);
	const session = researchSession(
		harness.cwd,
		createDesktopFailureCandidateSink(harness.context, () => true),
	);
	await session.execute("research_loop", start);
	await expect(session.event("message_end", exhausted)).resolves.toBeUndefined();
	expect(await harness.query()).toBeNull();
	expect(harness.call.mock.calls.map(([name]) => name)).toEqual(["provider.inspect", "provider.inspect"]);
});
