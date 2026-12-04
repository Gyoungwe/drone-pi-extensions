import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeBioEnvironmentTool } from "./bio/environment-tool.ts";
import { registerBioExtension } from "./bio/extension.ts";
import { makeEnvRegistryTool } from "./bio/registry-tool.ts";
import { makeSshTool } from "./ssh.ts";

/**
 * Full entry (`dist/index.mjs`): registers execution/write tools (`ssh`, `bio_environment`,
 * `bio_env_registry`) and the bioinformatics session hooks (`/run-on`, platform guidance,
 * large bio file read guard). Read-only tools live in `dist/index.readonly.mjs`.
 */
export default function piLabTools(pi: ExtensionAPI) {
	pi.registerTool(makeSshTool({ events: pi.events }));
	pi.registerTool(makeBioEnvironmentTool({ events: pi.events }));
	pi.registerTool(makeEnvRegistryTool({ events: pi.events }));
	registerBioExtension(pi);
}
