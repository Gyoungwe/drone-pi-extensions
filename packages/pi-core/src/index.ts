import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCoreCommands } from "./commands.js";
import { requestMemoryIdentity } from "./memory/context.js";
import { memoryDirs } from "./memory/locations.js";
import { migrateLegacyMemory } from "./memory/migrate.js";
import { hasDurableMemorySection, memoryBulkPrompt } from "./memory/prompt.js";
import { makeMemorySaveTool } from "./memory/tool.js";
import { readCoreSettings } from "./settings.js";
import { useLanguageSettings } from "./task-runtime/host-language.js";
import { createTaskApplication } from "./task-runtime/owner.js";
import { makeTodoTool } from "./tools/todo.js";
import { registerTodoReminder } from "./tools/todo-reminder.js";

/** Copy 0.x memory (`.pi/memory`, `<agentDir>/memory/global`) once; the old directories stay. */
function migrateMemory(pi: ExtensionAPI, ctx: ExtensionContext) {
	const globalDir = readCoreSettings(pi.getSettings()).globalMemoryDir;
	const global = memoryDirs({ layer: "global", globalDir });
	migrateLegacyMemory(global.legacy, global.dir);
	if (!ctx.isProjectTrusted()) return;
	const project = memoryDirs({ layer: "project", projectPath: ctx.cwd });
	migrateLegacyMemory(project.legacy, project.dir);
}

/**
 * Full entry (`dist/index.mjs`): `todo`, `memory_save` and the `/pi-core-*` commands.
 * The legacy `task_plan` workbench gate is off by default and only attached when
 * `PI_CORE_TASK_WORKBENCH=on` is explicitly set. Read-only tools live in `dist/index.readonly.mjs`.
 */
export default function piCore(pi: ExtensionAPI) {
	useLanguageSettings(() => pi.getSettings());
	// Settings are read when used: Pi does not allow action methods while the extension loads.
	if (readCoreSettings(undefined).taskWorkbench) {
		createTaskApplication([], {
			localReadCheck: () => readCoreSettings(pi.getSettings()).taskWorkbench,
		}).attach(pi);
	}
	registerCoreCommands(pi);
	pi.registerTool(makeTodoTool(pi));
	registerTodoReminder(pi);
	pi.registerTool(makeMemorySaveTool(pi));
	pi.on("session_start", (_event, ctx) => {
		migrateMemory(pi, ctx);
		const { legacy } = readCoreSettings(pi.getSettings());
		if (legacy.length && ctx.hasUI)
			ctx.ui.notify(
				`pi-core: rename ${legacy.join(", ")} to the PI_CORE_* names (old names go away in pi-core 2.0).`,
				"warning",
			);
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (!ctx.isProjectTrusted()) return;
		if (hasDurableMemorySection(event.systemPrompt)) return;
		const identity = await requestMemoryIdentity(pi.events, {
			sessionId: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
		});
		const bulk = memoryBulkPrompt(ctx.cwd, readCoreSettings(pi.getSettings()).globalMemoryDir, identity);
		return bulk ? { systemPrompt: `${event.systemPrompt}\n\n${bulk}` } : undefined;
	});
}
