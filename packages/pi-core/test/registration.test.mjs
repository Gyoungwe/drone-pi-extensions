import { EventEmitter } from "node:events";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { buildDoctorReport, buildExampleReport, parseExampleArgs } from "../src/commands.ts";
import piCoreReadOnly from "../src/index.readonly.ts";
import piCore from "../src/index.ts";
import * as lib from "../src/lib.ts";

function fakePi(events = createEventBus()) {
	const tools = [];
	const commands = new Map();
	const hooks = new Map();
	const pi = {
		events,
		on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
		registerTool: (tool) => tools.push(tool),
		registerCommand: (name, definition) => commands.set(name, definition),
		getAllTools: () => tools.map((tool) => ({ name: tool.name })),
		getCommands: () => [...commands.keys()].map((name) => ({ name })),
		getSettings: () => ({}),
		appendEntry: () => undefined,
		sendMessage: () => undefined,
		sendUserMessage: vi.fn(),
	};
	return { pi, tools, commands, hooks };
}

describe("entries", () => {
	it("keeps write tools in the full entry; the read-only entry adds only the identity-limited memory_save", async () => {
		const full = fakePi();
		const readOnly = fakePi();
		piCore(full.pi);
		piCoreReadOnly(readOnly.pi);
		expect(readOnly.tools.map((tool) => tool.name)).not.toContain("memory_save");
		for (const handler of readOnly.hooks.get("session_start")) await handler({ type: "session_start" }, {});
		const fullNames = full.tools.map((tool) => tool.name).sort();
		const readNames = readOnly.tools.map((tool) => tool.name).sort();
		expect(fullNames).toEqual(["memory_save", "todo"]);
		expect(readNames).toEqual(["ask_user", "memory_save", "set_status", "workbench_status"]);
		const writers = readOnly.tools.filter((tool) => tool.annotations?.readOnlyHint !== true);
		expect(writers.map((tool) => tool.name)).toEqual(["memory_save"]);
		for (const name of ["todo", "memory_save"])
			expect(full.tools.find((tool) => tool.name === name)).toMatchObject({
				annotations: { readOnlyHint: false },
				namespace: { name: "pi-core" },
				exposure: "direct",
			});
		for (const tool of [...full.tools, ...readOnly.tools]) expect(tool).not.toHaveProperty("drone");
		for (const removed of ["deliver_files", "workbench_plan", "workbench_todo", "workbench_memory_save"])
			expect([...fullNames, ...readNames]).not.toContain(removed);
	});

	it("the library exports no extension factory and no Pi registration", () => {
		expect(lib).not.toHaveProperty("default");
		expect(typeof lib.listMemories).toBe("function");
	});
});

describe("commands", () => {
	it("registers /pi-core-doctor and /pi-core-example, and the 0.x names as warned aliases", async () => {
		const { pi, commands } = fakePi();
		piCore(pi);
		expect([...commands.keys()].filter((name) => /doctor|example/.test(name)).sort()).toEqual([
			"drone-doctor",
			"drone-example",
			"pi-core-doctor",
			"pi-core-example",
		]);
		const notify = vi.fn();
		await commands.get("drone-doctor").handler("", { mode: "interactive", ui: { notify } });
		expect(JSON.parse(notify.mock.calls[0][0])).toMatchObject({
			schemaVersion: 2,
			command: "pi-core-doctor",
		});
		expect(notify.mock.calls[1][0]).toContain("renamed to /pi-core-doctor");
	});

	it("doctor resolves the Pi host and reports missing tools; example reports blockers", () => {
		const { pi } = fakePi();
		piCore(pi);
		piCoreReadOnly(pi);
		const doctor = buildDoctorReport(pi);
		expect(doctor).toMatchObject({ status: "pass", host: { version: "1.7.0" } });
		expect(buildDoctorReport({ getAllTools: () => [], getCommands: () => [] }, "1.7.0").status).toBe(
			"blocked",
		);
		expect(buildDoctorReport(pi, "2.0.0").checks.find((check) => check.id === "pi-host-version").status).toBe(
			"incompatible",
		);
		expect(buildExampleReport({ getAllTools: () => [] })).toMatchObject({
			command: "pi-core-example",
			status: "blocked",
		});
		expect(parseExampleArgs("analysis --run assess inputs")).toEqual({
			mode: "run",
			example: "analysis",
			question: "assess inputs",
		});
		const all = {
			getAllTools: () => ["analysis_list_adapters", "analysis_assess_readiness"].map((name) => ({ name })),
		};
		expect(buildExampleReport(all, "preview", "q", { example: "analysis" }).status).toBe("needs-container");
		expect(
			buildExampleReport(all, "preview", "q", { example: "analysis", containerAvailable: true }).status,
		).toBe("ready");
	});
});

describe("task session ownership", () => {
	it("a restored session never borrows another owner from a session-manager property", async () => {
		const prev = process.env.PI_CORE_TASK_WORKBENCH;
		process.env.PI_CORE_TASK_WORKBENCH = "on";
		try {
			function host() {
				const emitter = new EventEmitter();
				const events = {
					on(name, handler) {
						emitter.on(name, handler);
						return () => emitter.off(name, handler);
					},
					emit: (name, value) => emitter.emit(name, value),
				};
				const { pi, hooks } = fakePi(events);
				piCore(pi);
				const readJournal = () => {
					let journal;
					const remove = pi.events.on("drone:task-runtime/v1", (value) => {
						journal = value.registry.journal;
					});
					pi.events.emit("drone:task-runtime/request/v1", { version: 1 });
					remove();
					return journal;
				};
				return { hooks, readJournal };
			}
			const first = host();
			const restored = host();
			const original = first.readJournal();
			expect(restored.readJournal()).not.toBe(original);
			const manager = {
				getSessionFile: () => undefined,
				getSessionId: () => "restored",
				getBranch: () => [],
			};
			Object.defineProperty(manager, "__drone_task_workbench_v2", {
				value: { version: 2, journal: original },
			});
			const ctx = {
				cwd: process.cwd(),
				sessionManager: manager,
				isProjectTrusted: () => false,
				hasUI: false,
			};
			for (const handler of restored.hooks.get("session_start") ?? []) await handler({}, ctx);
			expect(restored.readJournal()).not.toBe(original);
		} finally {
			if (prev === undefined) delete process.env.PI_CORE_TASK_WORKBENCH;
			else process.env.PI_CORE_TASK_WORKBENCH = prev;
		}
	});
});
