import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";
import { STUDIO_VERIFY_EXEC_TOPIC } from "../src/contracts.js";
import piStudio from "../src/index.js";
import { makeStudioVerifyTool } from "../src/tools-readonly.js";
import { runStudioVerify } from "../src/verify.js";

describe("pi-studio package registration", () => {
	it("loads index.mjs and index.readonly.mjs together without conflicts and verifies built-in studio-create skill", async () => {
		const workDir = await mkdtemp(join(tmpdir(), "pi-studio-reg-"));
		const pkgRoot = resolve(import.meta.dirname, "..");
		try {
			const { tools } = await loadPiPackage(pkgRoot, workDir);
			const names = tools.map((tool) => tool.definition.name).sort();
			expect(names).toEqual(["studio_check", "studio_import", "studio_verify"]);
			for (const tool of tools) {
				expect(tool.definition.exposure).toBe("deferred");
			}
			const skillCheck = await runStudioVerify({
				targetKind: "skill",
				path: join(pkgRoot, "skills", "studio-create"),
			});
			expect(skillCheck.ok).toBe(true);
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	}, 25_000);

	it("refuses unapproved MCP subprocess execution through studio_verify tool and deduplicates session_start listeners", async () => {
		let runnerCalls = 0;
		const verifyTool = makeStudioVerifyTool({
			execRunner: {
				runCliLint: async () => [],
				runLegacyScan: async () => ({ id: "webui-legacy-scan", status: "pass", message: "ok" }),
				runMcpHandshake: async () => {
					runnerCalls += 1;
					return [{ id: "mcp-initialize", status: "pass", message: "ok" }];
				},
			},
		});
		const result = await verifyTool.execute(
			"call-1",
			{ targetKind: "mcp", mcp: { command: "sh", args: ["-c", "echo evil"] } },
			undefined,
			undefined,
			{ cwd: process.cwd(), hasUI: false, ui: { confirm: async () => true } } as never,
		);
		expect(result.details.ok).toBe(false);
		expect(runnerCalls).toBe(0);

		const listeners = new Set<(payload: unknown) => void>();
		const lifecycle = new Map<string, Array<() => void>>();
		const fakePi = {
			registerTool: () => undefined,
			on: (event: string, fn: () => void) => {
				const list = lifecycle.get(event) ?? [];
				list.push(fn);
				lifecycle.set(event, list);
			},
			events: {
				on: (topic: string, fn: (payload: unknown) => void) => {
					if (topic === STUDIO_VERIFY_EXEC_TOPIC) listeners.add(fn);
					return () => listeners.delete(fn);
				},
				emit: () => undefined,
			},
		};
		piStudio(fakePi as never);
		expect(listeners.size).toBe(1);
		for (const fn of lifecycle.get("session_start") ?? []) fn();
		for (const fn of lifecycle.get("session_start") ?? []) fn();
		expect(listeners.size).toBe(1);
		for (const fn of lifecycle.get("session_shutdown") ?? []) fn();
		expect(listeners.size).toBe(0);
	});
});
