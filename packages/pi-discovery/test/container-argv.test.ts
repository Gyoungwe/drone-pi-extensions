import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContainerSandboxArgv, prepareSandboxRunDirectory } from "@gyoungwe/node-runtime/execution";
import { expect, it } from "vitest";

// The model chooses runDirectory (pattern ^runs/); it ends up in Docker's CSV `--mount` value.
const injected = "runs/x,src=/etc";
const limits = { maxPids: 64, memoryBytes: 1, cpus: 1, tmpfsBytes: 1 };
const request = (runDirectory: string) => ({
	requestId: "r1",
	language: "python" as const,
	code: "print(1)",
	runDirectory,
	timeoutMs: 1000,
	maxOutputBytes: 100,
	dataClassification: "public" as const,
});

it("refuses a run directory that would add fields to the --mount value", async () => {
	const project = await realpath(await mkdtemp(join(tmpdir(), "discovery-mount-")));
	try {
		await expect(prepareSandboxRunDirectory(project, injected)).rejects.toThrow("commas");
		expect(await readdir(project)).toEqual([]);
		expect(() =>
			buildContainerSandboxArgv(request(injected), join(project, injected), {
				projectRoot: project,
				...limits,
			}),
		).toThrow("commas");
		const argv = buildContainerSandboxArgv(request("runs/ok"), join(project, "runs/ok"), {
			projectRoot: project,
			...limits,
		});
		expect(argv).toContain(`type=bind,src=${join(project, "runs/ok")},dst=/workspace/runs`);
	} finally {
		await rm(project, { recursive: true, force: true });
	}
});
