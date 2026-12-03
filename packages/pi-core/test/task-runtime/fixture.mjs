/** Canonical plugin-owned rules; no host implementation or copied test algorithm. */

import { createTaskApplicationState } from "../../src/task-runtime/application-state.ts";
import { registerWorkbench as registerNativeWorkbench } from "../../src/task-runtime/native-adapter.ts";
import { createTaskWorkbench as createWorkbench } from "../../src/task-runtime/workbench.ts";
export function registerWorkbench(pi, options = {}) {
	return registerNativeWorkbench(pi, { ...options, application: createTaskApplicationState() });
}
export function createTaskWorkbench(options) {
	return createWorkbench(options);
}
export * from "../../src/task-runtime/runtime.ts";
export * from "../../src/task-runtime/workbench.ts";
