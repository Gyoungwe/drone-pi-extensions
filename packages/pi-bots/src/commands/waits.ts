import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { BOT_EVENTS } from "../events.js";
import { cancelWait } from "../store/waits.js";

function notify(
	ctx: ExtensionCommandContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(text, level);
}

async function handleWaitCommand(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	args: string,
): Promise<void> {
	const match = /^cancel\s+(\S+)$/u.exec(args.trim());
	if (!match) {
		notify(ctx, "Usage: /wait cancel <id>", "warning");
		return;
	}
	const [, waitId] = match;
	try {
		const wait = cancelWait(waitId);
		pi.events.emit(BOT_EVENTS.waitChanged, Object.freeze({ v: 1, action: "cancel", waitId: wait.id, wait }));
		notify(ctx, `Cancelled wait ${wait.id}.`, "info");
	} catch (error) {
		notify(ctx, `Failed to cancel wait "${waitId}": ${errorMessage(error)}`, "error");
	}
}

export function registerWaitsCommands(pi: ExtensionAPI): void {
	pi.registerCommand("wait", {
		description: "Cancel an armed wait trigger: /wait cancel <id>",
		handler: async (args, ctx) => {
			await handleWaitCommand(pi, ctx, args);
		},
	});
}
