import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { researchConfig } from "./config.js";
import { registerPiConnectors } from "./connectors/tools.js";
import { nodeSourceFiles } from "./evidence-node-files.js";
import { registerEvidenceReadTools } from "./evidence-tools.js";
import { answerResearchReads } from "./research-read-topic.js";
import { registerCitationVerifyTool } from "./web/citation-verify.js";
import { registerFetchContentTool } from "./web/fetch-content.js";
import { registerLiteratureFulltextTool } from "./web/literature-fulltext.js";
import { registerLiteratureSearchTool } from "./web/literature-search.js";
import { registerWebSearchTool } from "./web/web-search.js";
import { registerZoteroStatusTool } from "./zotero-status-tool.js";

/**
 * Read-only entry (`dist/index.readonly.mjs`, docs/PI-EXTENSION-CONVENTIONS.md §5): every tool
 * here only reads, and the only listener answers the `pi-research:read` topic. Bot sessions load
 * this entry alone; the full entry registers the rest and never repeats a tool.
 */
export default function piResearchReadOnly(pi: ExtensionAPI): void {
	const register = (tool: object) => pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
	const host = { registerTool: register, events: pi.events, getSettings: () => pi.getSettings() };
	// A pi-subagent child keeps no evidence receipts of its own; its parent owns the research run.
	if (process.env.PI_SUBAGENT_CHILD !== "1")
		registerEvidenceReadTools(host, {
			files: nodeSourceFiles,
			sourceDir: () => researchConfig(pi.getSettings()).sourceDir,
			extraSourceDirs: () => researchConfig(pi.getSettings()).extraSourceDirs,
		});
	registerPiConnectors(host);
	registerZoteroStatusTool(host);
	registerWebSearchTool(host);
	registerFetchContentTool(host);
	registerLiteratureSearchTool(host);
	registerLiteratureFulltextTool(host);
	registerCitationVerifyTool(host);
	answerResearchReads(pi);
}
