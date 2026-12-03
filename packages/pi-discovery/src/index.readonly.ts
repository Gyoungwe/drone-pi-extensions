import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createNativeHost, discoverySettings, type NativeDiscoveryOptions } from "./native-host.js";
import { createWorkspaceAccess } from "./runtime-workspace.js";
import { readTools } from "./tools.js";

/** Read-only entry: journal status and records. It writes nothing and reads a legacy journal in place. */
export default async function discoveryReadOnlyExtension(
	pi: ExtensionAPI,
	options: NativeDiscoveryOptions = {},
): Promise<void> {
	const host = createNativeHost(() => options.stateDirectory ?? discoverySettings(pi).dir);
	for (const tool of readTools(createWorkspaceAccess(host.capabilities), host.run)) pi.registerTool(tool);
	pi.on("session_shutdown", async () => {
		await host.close("Discovery read-only session closed");
	});
}
