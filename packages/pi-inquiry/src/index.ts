import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { InquiryHostEventBuffer } from "./host-topics.js";
import { configuredDirectory, createNativeHost, type NativeInquiryOptions } from "./native-root.js";
import { createNativeWrites } from "./native-writes.js";
import { phase4WriteTools } from "./phase4-write-tools.js";
import { answerRecordRequests } from "./record-topic.js";
import { computeRerunExecutor } from "./rerun-tool.js";
import { createInquiryRuntimeWithEngine } from "./runtime.js";
import { createInquirySqliteEngine } from "./sqlite-engine.js";
import { writeTools } from "./tools.js";

export type { NativeInquiryOptions } from "./native-root.js";

/**
 * Full entry: the write tools, harness event topics and the `pi-inquiry:record` responder.
 * `inquiry_read` lives in the read-only entry (dist/index.readonly.mjs); Pi loads both by default.
 */
export default async function inquiryExtension(
	pi: ExtensionAPI,
	options: NativeInquiryOptions = {},
): Promise<void> {
	const signal = () => host.signal;
	const writes = createNativeWrites(signal, options.leaseDirectory);
	const host = createNativeHost(
		() => options.stateDirectory ?? configuredDirectory(pi),
		writes.handler,
		writes.migrate,
	);
	const hostEvents = new InquiryHostEventBuffer();
	const runtime = await createInquiryRuntimeWithEngine(
		{
			signal: host.signal,
			capabilities: host.capabilities,
			hostEvents,
			onHostFacts: (projectId, events) =>
				pi.appendEntry("pi-inquiry.fact", { v: 1, kind: "host-events", projectId, events }),
			rerunExecutor: () => {
				const caller = host.current();
				return caller ? computeRerunExecutor(caller.context) : undefined;
			},
		},
		createInquirySqliteEngine(),
	);
	for (const tool of writeTools(runtime, host.run)) pi.registerTool(tool);
	for (const tool of phase4WriteTools()) pi.registerTool(tool);
	const subscriptions: Array<() => void> = [];
	// `/reload` drops bus listeners; subscribe again on every session start.
	pi.on("session_start", (_event, ctx) => {
		for (const stop of subscriptions.splice(0)) stop();
		hostEvents.subscribe(pi.events);
		subscriptions.push(() => hostEvents.dispose(), answerRecordRequests(pi.events, runtime, host, ctx));
	});
	pi.on("session_shutdown", async () => {
		for (const stop of subscriptions.splice(0)) stop();
		await host.close("Native Inquiry session closed");
		await runtime.dispose();
		await writes.dispose();
	});
}
