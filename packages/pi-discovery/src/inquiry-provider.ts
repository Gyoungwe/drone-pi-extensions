import type { DiscoveryInquiryPort } from "./ports.js";
import type { RuntimePorts } from "./runtime-ports.js";

/**
 * Records reach pi-inquiry over `pi.events` (`pi-inquiry:record` v1, see native-writes.ts); the JSON
 * stays asserted data. Inquiry replaces the project ID with its own bound ledger's.
 */
export function inquiryProvider(
	capabilities: RuntimePorts,
	discoveryProjectId: string,
): DiscoveryInquiryPort {
	const write = async (kind: "question" | "attempt" | "finding", record: { readonly projectId: string }) => {
		if (record.projectId !== discoveryProjectId)
			throw new Error("Discovery record belongs to another project");
		await capabilities.call("inquiry.record", { kind, record });
	};
	return {
		recordQuestion: (record) => write("question", record),
		recordAttempt: (record) => write("attempt", record),
		recordFinding: (record) => write("finding", record),
	};
}
