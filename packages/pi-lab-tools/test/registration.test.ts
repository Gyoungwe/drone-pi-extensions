import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import piLabTools from "../src/index.js";
import piLabToolsReadOnly from "../src/index.readonly.js";
import * as lib from "../src/lib.js";

interface RegisteredTool {
	name: string;
	exposure?: string;
	namespace?: { name: string; description?: string };
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
}

function makeFakePi() {
	const tools: RegisteredTool[] = [];
	const commands: string[] = [];
	const hooks: string[] = [];
	const pi = {
		events: { emit: () => undefined, on: () => () => undefined },
		registerTool: (tool: RegisteredTool) => {
			tools.push(tool);
		},
		registerCommand: (name: string) => {
			commands.push(name);
		},
		on: (event: string) => {
			hooks.push(event);
		},
		appendEntry: () => undefined,
	};
	return { pi: pi as never, tools, commands, hooks };
}

describe("pi-lab-tools registration and boundaries", () => {
	it("registers disjoint tools across full and read-only entries with expected namespaces and exposure", () => {
		const ro = makeFakePi();
		const full = makeFakePi();
		piLabToolsReadOnly(ro.pi);
		piLabTools(full.pi);

		expect(ro.tools.map((t) => t.name).sort()).toEqual([
			"bio_db",
			"compute_route",
			"show_image",
			"ssh_hosts",
			"task_list",
			"task_read",
		]);
		expect(full.tools.map((t) => t.name).sort()).toEqual([
			"bio_env_registry",
			"bio_environment",
			"direct_job",
			"omics_fetch",
			"ssh",
			"ssh_probe",
			"task_cancel",
			"task_start",
		]);
		expect(full.commands).toEqual(["run-on"]);
		expect(full.hooks).toEqual(
			expect.arrayContaining(["session_start", "session_tree", "before_agent_start", "tool_call"]),
		);

		const overlap = ro.tools.filter((t) => full.tools.some((other) => other.name === t.name));
		expect(overlap).toEqual([]);

		for (const tool of ro.tools) {
			expect(tool.annotations?.readOnlyHint).toBe(true);
			expect(tool.namespace?.name.startsWith("domain.")).toBe(true);
		}
		for (const tool of full.tools) {
			expect(tool.namespace?.name.startsWith("domain.")).toBe(true);
			expect(tool.exposure).toBe("deferred");
		}

		const byName = new Map([...ro.tools, ...full.tools].map((t) => [t.name, t]));
		expect(byName.get("show_image")?.exposure).toBe("direct");
		expect(byName.get("show_image")?.namespace?.name).toBe("domain.figures-presentation");
		expect(byName.get("bio_db")?.exposure).toBe("deferred");
		expect(byName.get("bio_db")?.namespace?.name).toBe("domain.bio-databases");
		expect(byName.get("ssh_hosts")?.exposure).toBe("deferred");
		expect(byName.get("ssh_hosts")?.namespace?.name).toBe("domain.data-compute");
		expect(byName.get("compute_route")?.exposure).toBe("deferred");
		expect(byName.get("compute_route")?.namespace?.name).toBe("domain.data-compute");
		expect(byName.get("ssh")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("ssh")?.annotations?.destructiveHint).toBe(true);
		expect(byName.get("ssh_probe")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("ssh_probe")?.annotations?.destructiveHint).toBe(false);
		expect(byName.get("ssh_probe")?.namespace?.name).toBe("domain.data-compute");
		expect(byName.get("bio_environment")?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get("bio_env_registry")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("omics_fetch")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("omics_fetch")?.annotations?.destructiveHint).toBe(false);
		expect(byName.get("omics_fetch")?.namespace?.name).toBe("domain.data-compute");
		expect(byName.get("task_start")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("task_cancel")?.annotations?.destructiveHint).toBe(true);
		expect(byName.get("task_list")?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get("task_read")?.annotations?.readOnlyHint).toBe(true);
	});
});

describe("pi-lab-tools exports and readonly bundle", () => {
	it("exports no default from lib.ts and exposes required topics and helpers", () => {
		expect("default" in lib).toBe(false);
		expect(lib.LAB_TOOLS_SSH_HOSTS_TOPIC).toBe("pi-lab-tools:ssh-hosts/v1");
		expect(lib.LAB_TOOLS_SSH_ACTIVITY_TOPIC).toBe("pi-lab-tools:ssh-activity/v1");
		expect(lib.LAB_TOOLS_REMOTE_POLICY_TOPIC).toBe("pi-lab-tools:remote-policy/v1");
		expect(lib.RUN_ON_CUSTOM_TYPE).toBe("drone-run-on-v1");
		expect(lib.ENV_MANAGER_VALUES).toEqual(["conda", "mamba", "micromamba", "uv", "venv", "system"]);
		expect(
			lib
				.readSshConfigAliases("Host hpc-1 *.local !bad\n  HostName 10.0.0.1\nHost gpu\n")
				.map((h) => h.alias),
		).toEqual(["hpc-1", "gpu"]);
	});

	it("keeps dist/index.readonly.mjs free of write and process APIs when built", async () => {
		const readonlyBundle = await readFile(
			resolve(import.meta.dirname, "../dist/index.readonly.mjs"),
			"utf8",
		).catch(() => null);
		if (!readonlyBundle) return;
		expect(readonlyBundle).not.toMatch(/child_process/u);
		expect(readonlyBundle).not.toMatch(
			/import\s*\{[^}]*\b(?:writeFile|writeFileSync|mkdir|mkdirSync|rename|renameSync|rm|rmSync|unlink|unlinkSync|appendFile|appendFileSync)\b[^}]*\}\s*from\s*["'](?:node:)?fs/u,
		);
		expect(readonlyBundle).not.toMatch(/(?:require|import)\s*\(\s*["'](?:node:)?(?:fs|child_process)/u);
	});
});
