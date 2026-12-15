import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { researchConfig } from "./config.js";
import { registerDepositTool } from "./evidence-loop.js";
import { nodeSourceFiles } from "./evidence-node-files.js";
import { registerPdfPageCliFallback } from "./pdf-page-render-cli.js";
import { registerResearchLoop } from "./research-loop.js";
import { registerZoteroWriteTools } from "./zotero-tools.js";

/**
 * Full entry (`dist/index.mjs`, docs/PI-EXTENSION-CONVENTIONS.md §5): only what writes — the note
 * deposit, the research run loop with its observing hooks, and the two Zotero writes. The
 * read-only entry registers every reading tool; plain Pi loads both.
 */
export default function piResearch(pi: ExtensionAPI): void {
	const register = (tool: object) => pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
	const host = { registerTool: register, events: pi.events, getSettings: () => pi.getSettings() };
	// Pi allows reading settings only once loading is over, so the legacy check waits for the session.
	pi.on("session_start", (_event, ctx) => {
		const legacy = researchConfig(pi.getSettings()).legacy;
		if (legacy.length)
			ctx.ui.notify(
				`pi-research: rename ${legacy.join(", ")} to PI_RESEARCH_* (README "Configuration")`,
				"warning",
			);
	});
	registerPdfPageCliFallback(pi);
	// A pi-subagent child neither writes nor runs research of its own; its parent does.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	registerDepositTool(host, nodeSourceFiles, () => researchConfig(pi.getSettings()).extraSourceDirs);
	registerResearchLoop({ registerTool: register, on: pi.on.bind(pi), events: pi.events });
	registerZoteroWriteTools(host);
}
