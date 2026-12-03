import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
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
const argv = (project: string, runDirectory: string, source = join(project, runDirectory)) =>
	buildContainerSandboxArgv(request(runDirectory), source, { projectRoot: project, ...limits });
const mountValue = (args: readonly string[]) => args[args.indexOf("--mount") + 1];

async function withProject(test: (project: string) => Promise<void>) {
	const project = await realpath(await mkdtemp(join(tmpdir(), "discovery-mount-")));
	try {
		await test(project);
	} finally {
		await rm(project, { recursive: true, force: true });
	}
}

it("refuses a run directory that would add fields to the --mount value", async () => {
	await withProject(async (project) => {
		await expect(prepareSandboxRunDirectory(project, injected)).rejects.toThrow("commas");
		expect(await readdir(project)).toEqual([]);
		expect(() => argv(project, injected)).toThrow("commas");
		expect(mountValue(argv(project, "runs/ok"))).toBe(
			`type=bind,src=${join(project, "runs/ok")},dst=/workspace/runs`,
		);
	});
});

it("refuses CSV quoting, record breaks and every escape out of the project runs directory", async () => {
	await withProject(async (project) => {
		const outside = await realpath(await mkdtemp(join(tmpdir(), "discovery-outside-")));
		try {
			await mkdir(join(project, "runs"));
			await symlink(outside, join(project, "runs", "link"));
			const refused = [
				'runs/"x",type=bind',
				'runs/x"y',
				"runs/x\ntype=bind",
				"runs/x\rsrc=/etc",
				"runs/x\tsrc=/etc",
				"runs/../etc",
				"runs/x/../../etc",
				"runs//x",
				"runs/./x",
				"runs\\x",
				"/etc",
				"etc/runs/x",
				"runs/link",
				"runs/link/x",
			];
			for (const runDirectory of refused)
				await expect(prepareSandboxRunDirectory(project, runDirectory), runDirectory).rejects.toThrow();
			expect(await readdir(outside)).toEqual([]);
			for (const source of ['/p/"x"', "/p/x\ny", "/p/x,src=/etc"])
				expect(() => argv(project, "runs/ok", source), source).toThrow("commas");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
});

it("keeps an equals sign inside the single src field", async () => {
	await withProject(async (project) => {
		const source = await prepareSandboxRunDirectory(project, "runs/a=src=/etc");
		expect(source).toBe(join(project, "runs", "a=src=", "etc"));
		const fields = mountValue(argv(project, "runs/a=src=/etc", source)).split(",");
		expect(fields).toEqual(["type=bind", `src=${source}`, "dst=/workspace/runs"]);
	});
});
