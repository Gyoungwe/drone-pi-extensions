import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { executeUnifiedReport } from "./bot-comm.js";
import { botAskParentParameters, botReportDoneParameters } from "./handoff-schema.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

export { parseArtifacts, parseChecks, parseReceiptFields, reviewedFiles } from "./bot-comm-parse.js";

/** Thin backwards-compatible alias delegating to the unified `bot_report` kernel. */
export function makeBotReportDoneTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_report_done",
		label: "Bots · report done",
		description: "Submit a final structured receipt when your task is done or has failed.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botReportDoneParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeUnifiedReport(pi, raw, ctx, "bot_report_done"),
	};
}

/** Thin backwards-compatible alias delegating to the unified `bot_report` kernel. */
export function makeBotAskParentTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_ask_parent",
		label: "Bots · ask parent",
		description: "Report a blocker and ask the parent for the decision or information needed to continue.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botAskParentParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeUnifiedReport(pi, raw, ctx, "bot_ask_parent"),
	};
}
