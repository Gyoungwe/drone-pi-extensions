import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCoreCommands } from "./commands.js";
import { memoryDirs } from "./memory/locations.js";
import { migrateLegacyMemory } from "./memory/migrate.js";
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
 * Full entry (`dist/index.mjs`): everything that writes — the task runtime (task_plan, task_wait,
 * task_status, …), `todo`, `memory_save` and the `/pi-core-*` commands. The read-only tools live
 * in `dist/index.readonly.mjs`; load both (Pi does by default).
 */
export default function piCore(pi: ExtensionAPI) {
	useLanguageSettings(() => pi.getSettings());
	// Settings are read when used: Pi does not allow action methods while the extension loads.
	createTaskApplication([], {
		localReadCheck: () => readCoreSettings(pi.getSettings()).taskWorkbench,
	}).attach(pi);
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
}
