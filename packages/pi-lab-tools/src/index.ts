import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeBioEnvironmentTool } from "./bio/environment-tool.js";
import { registerBioExtension } from "./bio/extension.js";
import { makeOmicsFetchTool } from "./bio/omics-fetch.js";
import { makeEnvRegistryTool } from "./bio/registry-tool.js";
import { makeDirectJobTool } from "./compute/direct-job.js";
import { makeSshTool } from "./ssh.js";
import { makeSshProbeTool } from "./ssh-activity.js";
import { makeSshDownloadTool, makeSshUploadTool } from "./ssh-transfer.js";
import { makeTaskCancelTool, makeTaskStartTool } from "./tasks/tools.js";

/**
 * Full entry (`dist/index.mjs`): registers execution/write tools (`ssh`, `ssh_upload`, `ssh_download`,
 * `ssh_probe`, `bio_environment`, `bio_env_registry`, `omics_fetch`) and the bioinformatics session
 * hooks (`/run-on`, on-demand platform guidance, large bio file read guard). Read-only tools live in
 * `dist/index.readonly.mjs`.
 */
export default function piLabTools(pi: ExtensionAPI) {
	pi.registerTool(makeSshTool({ events: pi.events }));
	pi.registerTool(makeSshUploadTool({ events: pi.events }));
	pi.registerTool(makeSshDownloadTool({ events: pi.events }));
	pi.registerTool(makeDirectJobTool(pi.events));
	pi.registerTool(makeSshProbeTool({ events: pi.events }));
	pi.registerTool(makeTaskStartTool({ events: pi.events }));
	pi.registerTool(makeTaskCancelTool({ events: pi.events }));
	pi.registerTool(makeBioEnvironmentTool({ events: pi.events }));
	pi.registerTool(makeEnvRegistryTool({ events: pi.events }));
	pi.registerTool(makeOmicsFetchTool());
	registerBioExtension(pi);
}
