import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { requestMemoryIdentity } from "./memory/context.js";
import { hasDurableMemorySection } from "./memory/prompt.js";
import { createMemoryPromptCache } from "./memory/prompt-freeze.js";
import { MEMORY_SAVE_TOOL, makeMemorySaveTool } from "./memory/tool.js";
import { readCoreSettings } from "./settings.js";
import { makeAskUserTool } from "./tools/ask-user.js";
import { toolMeta, versioned } from "./tools/shared.js";
import { makeStatusTool } from "./tools/status.js";
import { readWorkbench } from "./workbench.js";

const UNTRUSTED_WORKBENCH_GUIDANCE =
	"This workspace is not trusted yet. Trust this workspace in your host UI to enable durable project memory and ledger access.";

const workbenchStatus: ToolDefinition = {
	name: "workbench_status",
	label: "Workbench · status",
	description:
		'Read this session\'s task list (from todo) and Workbench notes (from memory_save target "workbench").（查询工作台任务与待办事项）',
	parameters: { type: "object", properties: {}, additionalProperties: false },
	...toolMeta(true),
	exposure: "deferred",
	execute: async (_id, _params, _signal, _update, ctx) => {
		const data = readWorkbench(ctx.sessionManager.getBranch());
		if (!ctx.isProjectTrusted()) {
			return versioned({
				...data,
				untrustedWorkspace: true,
				code: "WORKSPACE_UNTRUSTED",
				guidance: UNTRUSTED_WORKBENCH_GUIDANCE,
			});
		}
		return versioned(data);
	},
};

/**
 * Read-only entry (`dist/index.readonly.mjs`, the one bot sessions load): `ask_user`,
 * `workbench_status`, the bulk durable memory block in the system prompt and `memory_save`
 * limited by the session identity: `access` from `pi-core:memory.context` decides each layer,
 * and without an identity it only reads.
 */
export default function piCoreReadOnly(pi: ExtensionAPI) {
	const promptCache = createMemoryPromptCache();
	pi.registerTool(makeAskUserTool(pi.events));
	pi.registerTool(makeStatusTool());
	pi.registerTool(workbenchStatus);
	pi.on("session_start", () => {
		// Pi reports a load error when two entries register one tool name, so this copy registers
		// once loading is done and only if no memory_save exists (the full entry's or a harness's).
		if (pi.getAllTools().some((tool) => tool.name === MEMORY_SAVE_TOOL)) return;
		pi.registerTool(makeMemorySaveTool(pi, { writesNeedIdentity: true }));
	});
	pi.on("before_agent_start", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (!ctx.isProjectTrusted()) {
			promptCache.clear(sessionId);
			return;
		}
		if (hasDurableMemorySection(event.systemPrompt)) return;
		const identity = await requestMemoryIdentity(pi.events, {
			sessionId,
			cwd: ctx.cwd,
		});
		const bulk = promptCache.resolve({
			sessionId,
			cwd: ctx.cwd,
			globalDir: readCoreSettings(pi.getSettings()).globalMemoryDir,
			identity,
			trusted: true,
		});
		if (bulk && event.systemPromptOptions?.sections) {
			event.systemPromptOptions.sections["pi-core"] = bulk;
		}
	});
	pi.on("session_compact", (_event, ctx) => promptCache.clear(ctx.sessionManager.getSessionId()));
	pi.on("session_tree", (_event, ctx) => promptCache.clear(ctx.sessionManager.getSessionId()));
	pi.on("session_before_switch", (_event, ctx) => promptCache.clear(ctx.sessionManager.getSessionId()));
	pi.on("session_shutdown", () => promptCache.clearAll());
}
