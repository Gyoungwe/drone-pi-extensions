import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createNativeHost, discoverySettings, type NativeDiscoveryOptions } from "./native-host.js";
import { createNativeWrites } from "./native-writes.js";
import { createDiscoveryRuntime } from "./runtime.js";
import { writeTools } from "./tools.js";

export type { NativeDiscoveryOptions } from "./native-host.js";

/**
 * Full entry: binding, plans, Inquiry records, kernels and execution. The read tools live in the
 * read-only entry (dist/index.readonly.mjs); Pi loads both by default.
 */
export default async function discoveryExtension(
	pi: ExtensionAPI,
	options: NativeDiscoveryOptions = {},
): Promise<void> {
	const settings = () => discoverySettings(pi);
	const writes = createNativeWrites(pi, settings, options);
	const host = createNativeHost(
		() => options.stateDirectory ?? settings().dir,
		writes.handler,
		writes.prepare,
	);
	const runtime = await createDiscoveryRuntime({
		applicationId: randomUUID(),
		signal: host.signal,
		capabilities: host.capabilities,
	});
	let creatorSessionId: string | undefined;
	// Kernels and leases belong to the session that created this projection.
	const creator = (context: ExtensionToolContext) => {
		const sessionId = context.sessionManager.getSessionId();
		if (creatorSessionId && creatorSessionId !== sessionId)
			throw new Error("Discovery tools belong to another SDK session");
		creatorSessionId = sessionId;
	};
	const ensureRoot = async () => {
		const caller = host.current();
		if (!caller) throw new Error("Discovery binding has no live caller");
		await writes.ensureRoot(caller);
	};
	for (const tool of writeTools(runtime, host.capabilities, host.run, ensureRoot, creator))
		pi.registerTool(tool);
	pi.on("session_shutdown", async () => {
		await host.close("Discovery native session closed");
		const closing = [...runtime.owners.values()].flatMap((owned) =>
			[...owned.kernels.values()]
				.filter(
					(kernel) =>
						kernel.creatorSessionId === creatorSessionId && owned.activeKernels.has(kernel.sessionId),
				)
				.map(async (kernel) => {
					await owned.service.disposeKernelSession(kernel.sessionId);
					owned.activeKernels.delete(kernel.sessionId);
				}),
		);
		const settled = await Promise.allSettled([...closing, runtime.dispose(), writes.dispose()]);
		const failures = settled.filter((result) => result.status === "rejected");
		if (failures.length)
			throw new AggregateError(
				failures.map((result) => result.reason),
				"Discovery cleanup failed; writer lease retained",
			);
	});
}
