import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeBioDatabaseTool } from "./bio/databases.ts";
import { makeComputeRouteTool } from "./compute/tool.ts";
import { makeShowImageTool } from "./show-image.ts";
import { makeSshHostsTool } from "./ssh-hosts.ts";

/**
 * Read-only entry (`dist/index.readonly.mjs`): registers only read-only tools with zero file-write
 * or child_process APIs (`ssh_hosts`, `bio_db`, `show_image`, `compute_route`).
 */
export default function piLabToolsReadOnly(pi: ExtensionAPI) {
	pi.registerTool(makeSshHostsTool({ events: pi.events }));
	pi.registerTool(makeBioDatabaseTool());
	pi.registerTool(makeShowImageTool());
	pi.registerTool(makeComputeRouteTool());
}
