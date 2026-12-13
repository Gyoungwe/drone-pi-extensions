import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readStatus } from "./decisions/status.js";
export default function status(pi: ExtensionAPI) {
	pi.registerCommand("fastbrain-status", {
		description: "Show task assistance mode and credential state",
		handler: async (_, ctx) => {
			const state = await readStatus(getAgentDir());
			ctx.ui.notify(JSON.stringify(state), "info");
		},
	});
}
