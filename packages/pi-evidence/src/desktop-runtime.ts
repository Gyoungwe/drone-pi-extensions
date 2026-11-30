import type { PluginNativeRuntimeFactory, PluginNativeSession } from "@gyoungwe/plugin-api/native";
import { EVIDENCE_TOOLS, registerPiEvidence } from "./index.js";

/** Every evidence tool only validates its call parameters, so all are declared read. */
const toolEffects: PluginNativeSession["toolEffects"] = Object.fromEntries(
	EVIDENCE_TOOLS.map((name) => [name, "read" as const]),
);

/**
 * Drone desktop owner: no host operations or capabilities, and the same read-only tools in
 * primary and read-only child sessions, so the facts do not change what is registered.
 */
const createDesktopRuntime: PluginNativeRuntimeFactory = async () => ({
	operations: {},
	createNativeSession: async () => ({
		toolEffects,
		extension: (pi) => {
			registerPiEvidence(pi);
		},
		dispose: () => Promise.resolve(),
	}),
	dispose: () => Promise.resolve(),
});

export default createDesktopRuntime;
