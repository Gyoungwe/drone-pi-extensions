import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeStudioCheckTool, makeStudioVerifyTool } from "./tools-readonly.js";

/**
 * Read-only entry (`dist/index.readonly.mjs`): registers only read-only tools with zero file-write
 * or child_process APIs (`studio_check`, `studio_verify`). When the full entry (`dist/index.mjs`)
 * is also loaded, it answers `pi-studio:verify.exec/v1` for bounded CLI/MCP verification probes.
 */
export default function piStudioReadOnly(pi: ExtensionAPI): void {
	pi.registerTool(makeStudioCheckTool());
	pi.registerTool(makeStudioVerifyTool({ events: pi.events }));
}
