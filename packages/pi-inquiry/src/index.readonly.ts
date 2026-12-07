import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configuredDirectory, createNativeHost, type NativeInquiryOptions } from "./native-root.js";
import { phase4ReadTools } from "./phase4-tools.js";
import { computeRerunExecutor } from "./rerun-tool.js";
import { createInquiryRuntimeWithEngine } from "./runtime.js";
import { createReadOnlyInquirySqliteEngine } from "./sqlite-readonly-engine.js";
import { readTool } from "./tools.js";

/** Read-only entry: `inquiry_read` only. It writes nothing and reads a legacy ledger in place. */
export default async function inquiryReadOnlyExtension(
	pi: ExtensionAPI,
	options: NativeInquiryOptions = {},
): Promise<void> {
	const host = createNativeHost(() => options.stateDirectory ?? configuredDirectory(pi));
	const runtime = await createInquiryRuntimeWithEngine(
		{
			signal: host.signal,
			capabilities: host.capabilities,
			followBinding: true,
			rerunExecutor: () => {
				const caller = host.current();
				return caller ? computeRerunExecutor(caller.context) : undefined;
			},
		},
		createReadOnlyInquirySqliteEngine(),
	);
	pi.registerTool(readTool(runtime, host.run));
	for (const tool of phase4ReadTools()) pi.registerTool(tool);
	pi.on("session_shutdown", async () => {
		await host.close("Inquiry read-only session closed");
		await runtime.dispose();
	});
}
