import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SessionLiteratureCache } from "./citation-grounding.js";
import { InquiryHostEventBuffer } from "./host-topics.js";
import { configuredDirectory, createNativeHost, type NativeInquiryOptions } from "./native-root.js";
import { createNativeWrites } from "./native-writes.js";
import { phase4WriteTools } from "./phase4-write-tools.js";
import { answerRecordRequests } from "./record-topic.js";
import { computeRerunExecutor } from "./rerun-tool.js";
import { isTrustedProjectWorkspace, ResearchLedgerAutoCapture } from "./research-ledger-auto-capture.js";
import { evaluateLedgerFreshness } from "./research-ledger-freshness.js";
import {
	BOT_HANDOFF_RECORDED_TOPIC,
	BOT_RECEIPT_TOPIC,
	FILES_DELIVERED_TOPIC,
	RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE,
	RESEARCH_LEDGER_SUMMARY_TOPIC,
} from "./research-ledger-schema.js";
import { formatResearchLedgerContext, readResearchLedger } from "./research-ledger-store.js";
import { createResearchLedgerTool } from "./research-ledger-tool.js";
import { createInquiryRuntimeWithEngine } from "./runtime.js";
import { createInquirySqliteEngine } from "./sqlite-engine.js";
import { writeTools } from "./tools.js";

export type { NativeInquiryOptions } from "./native-root.js";
export * from "./research-ledger-types.js";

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

function answerLedgerSummaryRequests(pi: ExtensionAPI, cwd: string, ctx?: ExtensionToolContext): () => void {
	return pi.events.on(RESEARCH_LEDGER_SUMMARY_TOPIC, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const req = raw as { v?: unknown; maxChars?: unknown; reply?: unknown };
		if (req.v !== 1 || typeof req.reply !== "function") return;
		const maxChars =
			typeof req.maxChars === "number" && Number.isSafeInteger(req.maxChars) && req.maxChars > 0
				? req.maxChars
				: 1200;
		const reply = req.reply as (result: Promise<unknown>) => void;
		if (!isTrustedProjectWorkspace(cwd, ctx)) {
			reply(Promise.resolve({ v: 1 as const, summary: null, ledger: null, freshness: undefined }));
			return;
		}
		reply(
			readResearchLedger(cwd).then(async (ledger) => {
				const freshness = await evaluateLedgerFreshness(cwd, ledger).catch(() => undefined);
				return {
					v: 1 as const,
					summary: formatResearchLedgerContext(ledger, maxChars, freshness),
					ledger,
					freshness,
				};
			}),
		);
	});
}

function registerResearchLedgerHooks(
	pi: ExtensionAPI,
	sessionCache: SessionLiteratureCache,
	autoCapture: ResearchLedgerAutoCapture,
): void {
	pi.on("tool_result", (event) => {
		if (!event.isError) ingestToolResultToCache(sessionCache, event.toolName, event.details, event.content);
		autoCapture.observeToolResult(event);
	});

	pi.on("agent_end", async (_event, ctx) => {
		const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : undefined;
		await autoCapture.flushTurn(cwd, ctx as ExtensionToolContext | undefined);
	});

	pi.on("context", async (event, ctx) => {
		const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
		const filtered = event.messages.filter(
			(msg) =>
				!(
					msg &&
					typeof msg === "object" &&
					"customType" in msg &&
					(msg as { customType?: unknown }).customType === RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE
				),
		);
		if (!isTrustedProjectWorkspace(cwd, ctx as ExtensionToolContext | undefined)) {
			return filtered.length !== event.messages.length ? { messages: filtered } : undefined;
		}
		const ledger = await readResearchLedger(cwd).catch(() => null);
		const freshness = ledger ? await evaluateLedgerFreshness(cwd, ledger).catch(() => undefined) : undefined;
		const summary = formatResearchLedgerContext(ledger, 1200, freshness);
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
	const autoCapture = new ResearchLedgerAutoCapture(pi, sessionCache);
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
	pi.registerTool(createResearchLedgerTool({ pi, sessionCache, turnBridge: autoCapture }));
	registerResearchLedgerHooks(pi, sessionCache, autoCapture);

	const subscriptions: Array<() => void> = [];
	// `/reload` drops bus listeners; subscribe again on every session start.
	pi.on("session_start", (_event, ctx) => {
		for (const stop of subscriptions.splice(0)) stop();
		autoCapture.reset();
		sessionCache.clear();
		hostEvents.subscribe(pi.events);
		const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
		subscriptions.push(
			() => hostEvents.dispose(),
			answerRecordRequests(pi.events, runtime, host, ctx),
			answerLedgerSummaryRequests(pi, cwd, ctx as ExtensionToolContext | undefined),
			pi.events.on(FILES_DELIVERED_TOPIC, (payload) => autoCapture.recordFilesDelivered(payload)),
			pi.events.on(BOT_HANDOFF_RECORDED_TOPIC, (payload) => autoCapture.recordBotHandoff(payload)),
			pi.events.on(BOT_RECEIPT_TOPIC, (payload) => autoCapture.recordBotReceipt(payload)),
		);
	});
	pi.on("session_shutdown", async () => {
		for (const stop of subscriptions.splice(0)) stop();
		autoCapture.reset();
		sessionCache.clear();
		await host.close("Native Inquiry session closed");
		await runtime.dispose();
		await writes.dispose();
	});
}
