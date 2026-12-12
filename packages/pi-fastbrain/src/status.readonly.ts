import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { openConfig } from "./config.js";
export default function status(pi: ExtensionAPI) {
	pi.registerCommand("fastbrain-status", {
		description: "Show task assistance mode and credential state",
		handler: async (_, ctx) => {
			const state = await openConfig(getAgentDir).read();
			ctx.ui.notify(JSON.stringify(state), "info");
		},
	});
}
