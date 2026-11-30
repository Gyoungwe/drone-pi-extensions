import { readFileSync } from "node:fs";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PluginNativeRuntimeFactory } from "@gyoungwe/plugin-api/native";
import type { PluginNativeSessionFacts, PluginRuntimeFactoryContext } from "@gyoungwe/plugin-api/runtime";
import { expect, it } from "vitest";
import createDesktopRuntime from "../src/desktop-runtime.js";

// The host loads this package into subagent child sessions only because of the manifest
// declaration, so the desktop owner must register nothing but the four read-only validators.

const manifest = JSON.parse(readFileSync(new URL("../plugin.manifest.json", import.meta.url), "utf8"));
const EVIDENCE_TOOLS = [
	"evidence_validate_analysis_plan",
	"evidence_validate_manifest",
	"evidence_validate_capsule",
	"evidence_verify_replay",
];
const FACTS: (PluginNativeSessionFacts | undefined)[] = [
	undefined,
	{ kind: "primary", readOnly: false },
	{ kind: "child", readOnly: true, files: "none" },
	{ kind: "child", readOnly: true, files: "read" },
];

it("declares read-only child session support owned by the desktop runtime", () => {
	expect(manifest.drone.nativeChildSessions).toBe("read-only");
	expect(manifest.entrypoints.desktopRuntime).toBe("./dist/desktop-runtime.mjs");
	expect(manifest.tools).toEqual(EVIDENCE_TOOLS);
});

/** A Pi API that only accepts tool registration: any hook, command, exec or event access throws. */
function recordingPi(tools: Map<string, ToolDefinition>): ExtensionAPI {
	const recorder = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
	};
	return new Proxy(recorder, {
		get(target, key) {
			if (key === "registerTool") return target.registerTool;
			throw new Error(`Evidence runtime touched pi.${String(key)}`);
		},
	}) as ExtensionAPI;
}

async function attach(factory: PluginNativeRuntimeFactory, facts: PluginNativeSessionFacts | undefined) {
	const capabilityCalls: string[] = [];
	const controller = new AbortController();
	const context: PluginRuntimeFactoryContext = {
		applicationId: "evidence-test",
		signal: controller.signal,
		resources: [],
		capabilities: {
			async call(name) {
				capabilityCalls.push(name);
				throw new Error(`Evidence runtime requested capability ${name}`);
			},
		},
		events: { changed: () => undefined },
	};
	const runtime = await factory(context);
	if (!runtime.createNativeSession) throw new Error("Evidence runtime has no native session adapter");
	const session = await runtime.createNativeSession(facts);
	const tools = new Map<string, ToolDefinition>();
	await session.extension(recordingPi(tools));
	return { runtime, session, tools, capabilityCalls };
}

const bundled: { default: PluginNativeRuntimeFactory } = await import(
	new URL("../dist/desktop-runtime.mjs", import.meta.url).href
);

it.each([
	["source", createDesktopRuntime],
	["bundle", bundled.default],
])("%s registers exactly the four read-only evidence tools for every session kind", async (_, factory) => {
	for (const facts of FACTS) {
		const { runtime, session, tools, capabilityCalls } = await attach(factory, facts);
		expect(Object.keys(runtime.operations)).toEqual([]);
		expect([...tools.keys()]).toEqual(EVIDENCE_TOOLS);
		expect(session.toolEffects).toEqual(Object.fromEntries(EVIDENCE_TOOLS.map((name) => [name, "read"])));
		expect(session.commandEffects).toBeUndefined();
		expect(session.eventEffects).toBeUndefined();
		expect(session.nativeOperations).toBeUndefined();
		expect(session.projection).toBeUndefined();
		for (const tool of tools.values()) expect(tool).toMatchObject({ drone: { readOnly: true } });
		await session.dispose();
		await runtime.dispose();
		expect(capabilityCalls).toEqual([]);
	}
});
