import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { requestMemoryIdentity } from "./memory/context.js";
import { memoryIndexPrompt } from "./memory/prompt.js";
import { readCoreSettings } from "./settings.js";
import { makeAskUserTool } from "./tools/ask-user.js";
import { toolMeta, versioned } from "./tools/shared.js";
import { readWorkbench } from "./workbench.js";

const workbenchStatus: ToolDefinition = {
	name: "workbench_status",
	label: "Workbench · status",
	description:
		'Read this session\'s task list (from todo) and Workbench notes (from memory_save target "workbench").',
	parameters: { type: "object", properties: {}, additionalProperties: false },
	...toolMeta(true),
	execute: async (_id, _params, _signal, _update, ctx) =>
		versioned(readWorkbench(ctx.sessionManager.getBranch())),
};

/**
 * Read-only entry (`dist/index.readonly.mjs`, the one bot sessions load): `ask_user`,
 * `workbench_status` and the memory index in the system prompt. It never writes.
 */
export default function piCoreReadOnly(pi: ExtensionAPI) {
	pi.registerTool(makeAskUserTool());
	pi.registerTool(workbenchStatus);
	pi.on("before_agent_start", async (event, ctx) => {
		if (!ctx.isProjectTrusted()) return;
		const identity = await requestMemoryIdentity(pi.events, {
			sessionId: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
		});
		const index = memoryIndexPrompt(ctx.cwd, readCoreSettings(pi.getSettings()).globalMemoryDir, identity);
		return index ? { systemPrompt: `${event.systemPrompt}\n\n${index}` } : undefined;
	});
}
