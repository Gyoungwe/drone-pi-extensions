import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { NativeHost } from "./native-root.js";
import type { InquiryRuntime } from "./runtime.js";
import type { WriteInput } from "./runtime-schema.js";

/**
 * `pi-inquiry:record` v1 (README "Events"): other extensions, such as pi-discovery, record a question,
 * attempt or finding into this workspace's bound ledger. A bus message carries no proof of origin, so the
 * write runs under Inquiry's own session context: its UI approves, its trust and cwd apply, and no
 * nested tool is reachable. A requester-supplied context is ignored.
 */
export const RECORD_TOPIC = "pi-inquiry:record";
interface RecordRequest {
	readonly v: 1;
	readonly kind: "question" | "attempt" | "finding";
	readonly record: Record<string, unknown>;
	readonly signal?: AbortSignal;
	reply(result: Promise<{ v: 1; projectId: string; authority: string }>): void;
}
const kinds = { question: "recordQuestion", attempt: "recordAttempt", finding: "recordFinding" } as const;
interface EventBus {
	on(channel: string, handler: (data: unknown) => void): () => void;
}

function isRequest(data: unknown): data is RecordRequest {
	if (!data || typeof data !== "object") return false;
	const value = data as Partial<RecordRequest>;
	return value.v === 1 && typeof value.reply === "function";
}

/** Keep Pi's lazy, stale-checked getters (a spread would freeze them), as Pi's own tool contexts do. */
function sessionToolContext(session: ExtensionContext): ExtensionToolContext {
	return Object.defineProperties(
		{},
		{
			...Object.getOwnPropertyDescriptors(session),
			tools: { value: [] },
			executeTool: {
				value: async () => {
					throw new Error("pi-inquiry:record requests cannot call other tools");
				},
			},
		},
	) as ExtensionToolContext;
}

export function answerRecordRequests(
	bus: EventBus,
	runtime: InquiryRuntime,
	host: NativeHost,
	session: ExtensionContext,
): () => void {
	return bus.on(RECORD_TOPIC, (data) => {
		if (!isRequest(data)) return;
		data.reply(
			host.run(sessionToolContext(session), data.signal, async (signal) => {
				const action = kinds[data.kind];
				if (!action || !data.record || typeof data.record !== "object")
					throw new Error("pi-inquiry:record needs kind question, attempt or finding and a record object");
				const status = (await runtime.read({ action: "status" })) as {
					state: string;
					projectId: string | null;
				};
				if (status.state !== "bound" || !status.projectId)
					throw new Error("Bind this workspace's Inquiry ledger (inquiry_bind) first");
				const request = { action, record: { ...data.record, projectId: status.projectId } } as WriteInput;
				const written = (await runtime.write(request, signal)) as { authority: string };
				return { v: 1 as const, projectId: status.projectId, authority: written.authority };
			}),
		);
	});
}
