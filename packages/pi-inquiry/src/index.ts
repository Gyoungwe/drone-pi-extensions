import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionLiteratureCache } from "./citation-grounding.js";
import { InquiryHostEventBuffer } from "./host-topics.js";
import { configuredDirectory, createNativeHost, type NativeInquiryOptions } from "./native-root.js";
import { createNativeWrites } from "./native-writes.js";
import { phase4WriteTools } from "./phase4-write-tools.js";
import { answerRecordRequests } from "./record-topic.js";
import { computeRerunExecutor } from "./rerun-tool.js";
import {
	RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE,
	RESEARCH_LEDGER_SUMMARY_TOPIC,
} from "./research-ledger-schema.js";
import { formatResearchLedgerContext, readResearchLedger } from "./research-ledger-store.js";
import { createResearchLedgerTool } from "./research-ledger-tool.js";
import { createInquiryRuntimeWithEngine } from "./runtime.js";
import { createInquirySqliteEngine } from "./sqlite-engine.js";
import { writeTools } from "./tools.js";

export type { NativeInquiryOptions } from "./native-root.js";

function ingestToolResultToCache(
	cache: SessionLiteratureCache,
	toolName: string,
	details: unknown,
	content: unknown,
): void {
	if (details) cache.ingestToolResult(toolName, details);
	if (!Array.isArray(content)) return;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const text = (part as { text?: unknown }).text;
		if (typeof text !== "string" || !text.trim().startsWith("{")) continue;
		try {
			cache.ingestToolResult(toolName, JSON.parse(text));
		} catch {
			// Non-JSON tool output text is ignored.
		}
	}
}

function answerLedgerSummaryRequests(pi: ExtensionAPI, cwd: string): () => void {
	return pi.events.on(RESEARCH_LEDGER_SUMMARY_TOPIC, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const req = raw as { v?: unknown; maxChars?: unknown; reply?: unknown };
		if (req.v !== 1 || typeof req.reply !== "function") return;
		const maxChars =
			typeof req.maxChars === "number" && Number.isSafeInteger(req.maxChars) && req.maxChars > 0
				? req.maxChars
				: 1200;
		const reply = req.reply as (result: Promise<unknown>) => void;
		reply(
			readResearchLedger(cwd).then((ledger) => ({
				v: 1 as const,
				summary: formatResearchLedgerContext(ledger, maxChars),
				ledger,
			})),
		);
	});
}

function registerResearchLedgerHooks(pi: ExtensionAPI, sessionCache: SessionLiteratureCache): void {
	pi.on("tool_result", (event) => {
		if (!event.isError) ingestToolResultToCache(sessionCache, event.toolName, event.details, event.content);
	});

	pi.on("context", async (event, ctx) => {
		const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
		const ledger = await readResearchLedger(cwd).catch(() => null);
		const summary = formatResearchLedgerContext(ledger, 1200);
		const filtered = event.messages.filter(
			(msg) =>
				!(
					msg &&
					typeof msg === "object" &&
					"customType" in msg &&
					(msg as { customType?: unknown }).customType === RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE
				),
		);
		if (!summary) {
			return filtered.length !== event.messages.length ? { messages: filtered } : undefined;
		}
		return {
			messages: [
				...filtered,
				{
					role: "custom",
					customType: RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE,
					content: summary,
					display: false,
					timestamp: Date.now(),
				},
			],
		};
	});
}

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
	const sessionCache = new SessionLiteratureCache();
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
	pi.registerTool(createResearchLedgerTool({ pi, sessionCache }));
	registerResearchLedgerHooks(pi, sessionCache);

	const subscriptions: Array<() => void> = [];
	// `/reload` drops bus listeners; subscribe again on every session start.
	pi.on("session_start", (_event, ctx) => {
		for (const stop of subscriptions.splice(0)) stop();
		hostEvents.subscribe(pi.events);
		const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
		subscriptions.push(
			() => hostEvents.dispose(),
			answerRecordRequests(pi.events, runtime, host, ctx),
			answerLedgerSummaryRequests(pi, cwd),
		);
	});
	pi.on("session_shutdown", async () => {
		for (const stop of subscriptions.splice(0)) stop();
		await host.close("Native Inquiry session closed");
		await runtime.dispose();
		await writes.dispose();
	});
}
