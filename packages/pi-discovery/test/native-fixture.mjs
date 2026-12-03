import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import full from "../dist/index.mjs";
import readOnly from "../dist/index.readonly.mjs";

/** Both `pi.extensions` entries on one fake Pi, as plain Pi loads an installed package by default. */
export async function tools(options = {}, bus = { emit: () => undefined }) {
	const registered = new Map();
	const listeners = [];
	const pi = {
		registerTool: (tool) => {
			assert(!registered.has(tool.name), `${tool.name} registered twice`);
			registered.set(tool.name, tool);
		},
		on: (name, listener) => listeners.push([name, listener]),
		getSettings: () => ({}),
		events: bus,
	};
	await full(pi, options);
	await readOnly(pi, options);
	registered.dispose = async () => {
		for (const [name, listener] of listeners.splice(0)) if (name === "session_shutdown") await listener();
	};
	return registered;
}
export const context = (cwd, overrides = {}) => ({
	cwd,
	hasUI: true,
	ui: { confirm: async () => true },
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "unit-session" },
	tools: [],
	executeTool: async () => {
		throw new Error("no nested tools");
	},
	...overrides,
});
export const call = (registered, name, cwd, input = {}, overrides = {}) =>
	registered.get(name).execute("test", input, undefined, undefined, context(cwd, overrides));
export const journal = (cwd) => join(cwd, ".pi/pi-discovery");
export const legacy = (cwd) => join(cwd, "runs/.drone-discovery");
export const exists = (path) =>
	lstat(path).then(
		() => true,
		() => false,
	);
