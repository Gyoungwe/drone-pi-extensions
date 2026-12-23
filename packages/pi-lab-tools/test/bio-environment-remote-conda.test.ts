import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRegistry, saveRegistry, upsertEnv, verifyArgv } from "../src/bio/env-registry.js";
import { parseRemoteProbe, remoteProbeScript } from "../src/bio/environment.js";
import { makeBioEnvironmentTool, PROBE_CACHE_TTL_MS } from "../src/bio/environment-tool.js";
import { makeEnvRegistryTool } from "../src/bio/registry-tool.js";
import { buildRemoteProbeScript, parseRemoteProbeOutput } from "../src/bio/remote-probe.js";
import type { SshHostEntry } from "../src/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeExec(filePath: string, body: string): void {
	writeFileSync(filePath, body, { mode: 0o755 });
	chmodSync(filePath, 0o755);
}

function runShell(
	script: string,
	env: Record<string, string>,
	cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("sh", ["-c", script], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function seedFakeRemoteHome(home: string, work: string): void {
	const condaBin = join(home, "miniconda3", "bin");
	mkdirSync(condaBin, { recursive: true });
	writeExec(join(condaBin, "samtools"), "#!/bin/sh\necho 'samtools 1.20'\n");
	writeExec(join(condaBin, "conda"), "#!/bin/sh\nsleep 10\n");
	writeExec(join(condaBin, "gatk"), "#!/bin/sh\nsleep 10\n");
	writeExec(join(condaBin, "nextflow"), "#!/bin/sh\nsleep 10\n");

	const rEnv = join(home, "miniconda3", "envs", "trpv2_r");
	mkdirSync(join(rEnv, "bin"), { recursive: true });
	mkdirSync(join(rEnv, "lib", "R", "library", "limma"), { recursive: true });
	mkdirSync(join(rEnv, "lib", "R", "library", "DESeq2"), { recursive: true });
	writeExec(join(rEnv, "bin", "Rscript"), "#!/bin/sh\nexit 1\n");

	const pyEnv = join(home, "miniconda3", "envs", "sc_py");
	mkdirSync(join(pyEnv, "bin"), { recursive: true });
	mkdirSync(join(pyEnv, "lib", "python3.11", "site-packages", "scanpy"), { recursive: true });
	mkdirSync(join(pyEnv, "lib", "python3.11", "site-packages", "anndata"), { recursive: true });
	mkdirSync(join(pyEnv, "lib", "python3.11", "site-packages", "Bio"), { recursive: true });
	writeExec(join(pyEnv, "bin", "python3"), "#!/bin/sh\nexit 1\n");

	const venvDir = join(work, ".venv");
	mkdirSync(join(venvDir, "bin"), { recursive: true });
	mkdirSync(join(venvDir, "lib", "python3.12", "site-packages", "pandas"), { recursive: true });
	writeFileSync(join(venvDir, "pyvenv.cfg"), "home = /usr/bin\n");
	writeExec(join(venvDir, "bin", "python3"), "#!/bin/sh\nexit 1\n");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const HOSTS: SshHostEntry[] = [{ alias: "hpc-bio", displayName: "Bio HPC", kind: "ssh" }];

const FAKE_PROBE_STDOUT = [
	"tool\tsamtools\tsamtools 1.20",
	"manager\tconda",
	"envinfo\ttrpv2_r\tconda\t/home/u/miniconda3/envs/trpv2_r\tRscript\tlimma,DESeq2",
	"envinfo\tsc_py\tconda\t/home/u/miniconda3/envs/sc_py\tpython3\tscanpy,anndata",
	"cpus\t32",
	"memkb\t134217728",
	"memfreekb\t67108864",
	"diskfreekb\t524288000",
	"uname\tLinux 6.1.0 x86_64",
	"shell\tbash",
].join("\n");

describe("bio_environment fast remote probe script (T-R4)", () => {
	it("completes non-login PATH, runs tools concurrently with 2s timeout, and scans Conda R/Python envs", async () => {
		const home = makeTempDir("pi-lab-remote-home-");
		const work = makeTempDir("pi-lab-remote-work-");
		seedFakeRemoteHome(home, work);

		const started = Date.now();
		const { code, stdout } = await runShell(
			remoteProbeScript(),
			{ HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
			work,
		);
		expect(code).toBe(0);
		expect(Date.now() - started).toBeLessThan(15_000);

		const env = parseRemoteProbe("hpc-bio", stdout);
		expect(env.envManager).toBe("conda");
		expect(env.tools.samtools).toBe("1.20");
		expect(env.tools.gatk).toBe("installed");
		expect(env.tools.nextflow).toBe("installed");
		expect(env.condaEnvs).toEqual(expect.arrayContaining(["trpv2_r", "sc_py", "venv"]));

		const trpv2 = env.discoveredEnvs?.find((e) => e.name === "trpv2_r");
		expect(trpv2?.tools.Rscript).toBe("installed");
		expect(trpv2?.packages).toEqual(expect.arrayContaining(["limma", "DESeq2"]));

		const scPy = env.discoveredEnvs?.find((e) => e.name === "sc_py");
		expect(scPy?.tools.python3).toBe("installed");
		expect(scPy?.packages).toEqual(expect.arrayContaining(["scanpy", "anndata", "biopython"]));
	});
});

describe("bio_environment registry persistence (T-R4)", () => {
	it("persists discovered envs to bio-envs.json while preserving manual fields and supports find", async () => {
		const agentDir = makeTempDir("pi-lab-agent-");
		const initial = upsertEnv(
			{ version: 1, envs: [] },
			{
				name: "trpv2_r",
				host: "hpc-bio",
				manager: "conda",
				prefix: "/home/u/miniconda3/envs/trpv2_r",
				tools: { Rscript: "4.3.2" },
				purpose: "TRPV2 differential expression",
				createdAt: "2026-12-01T00:00:00.000Z",
				verifiedAt: "2026-12-10T00:00:00.000Z",
				status: "ok",
			},
		);
		await saveRegistry(agentDir, initial);

		const run = vi.fn(async () => ({
			stdout: FAKE_PROBE_STDOUT,
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
		}));
		const envTool = makeBioEnvironmentTool({
			agentDir,
			hosts: async () => HOSTS,
			policy: async () => ({ action: "allow" }),
			run,
			now: () => Date.parse("2026-12-24T00:00:00.000Z"),
		});
		expect(envTool.annotations?.readOnlyHint).toBe(true);

		const res = await envTool.execute("probe-1", { host: "hpc-bio" }, undefined, undefined, {} as never);
		expect(res.details.tools.samtools).toBe("1.20");
		expect(run.mock.calls[0]?.[0]).toContain("GSSAPIAuthentication=no");

		const reg = await loadRegistry(agentDir);
		const trpv2 = reg.envs.find((e) => e.host === "hpc-bio" && e.name === "trpv2_r");
		expect(trpv2?.purpose).toBe("TRPV2 differential expression");
		expect(trpv2?.verifiedAt).toBe("2026-12-10T00:00:00.000Z");
		expect(trpv2?.tools.Rscript).toBe("4.3.2");
		expect(trpv2?.packages).toEqual(expect.arrayContaining(["limma", "DESeq2"]));

		const regTool = makeEnvRegistryTool({ agentDir, hosts: async () => HOSTS });
		const foundR = await regTool.execute(
			"find-r",
			{ action: "find", host: "hpc-bio", tools: ["Rscript", "limma", "DESeq2"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(foundR.details.envs.map((e) => e.name)).toContain("trpv2_r");

		const foundPy = await regTool.execute(
			"find-py",
			{ action: "find", host: "hpc-bio", tools: ["scanpy"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(foundPy.details.envs.map((e) => e.name)).toContain("sc_py");
	});
});

describe("bio_environment TTL cache and security invariants (T-R4)", () => {
	it("hits 30-min TTL cache with 0o600 permissions, supports refresh:true, and expires after TTL", async () => {
		const agentDir = makeTempDir("pi-lab-cache-");
		let currentMs = Date.parse("2026-12-24T01:00:00.000Z");
		const run = vi.fn(async () => ({
			stdout: "tool\tsamtools\tsamtools 1.21\ncpus\t16\nuname\tLinux 6.1 x86_64\n",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
		}));
		const tool = makeBioEnvironmentTool({
			agentDir,
			hosts: async () => HOSTS,
			policy: async () => ({ action: "allow" }),
			run,
			now: () => currentMs,
		});

		const first = await tool.execute("c1", { host: "hpc-bio" }, undefined, undefined, {} as never);
		expect(first.details.cachedAt).toBeUndefined();
		expect(statSync(join(agentDir, "pi-lab-tools", "host-probe-cache.json")).mode & 0o777).toBe(0o600);

		currentMs += 5 * 60 * 1000;
		const t0 = Date.now();
		const second = await tool.execute("c2", { host: "hpc-bio" }, undefined, undefined, {} as never);
		expect(Date.now() - t0).toBeLessThan(5_000);
		expect(run).toHaveBeenCalledTimes(1);
		expect(second.details.cachedAt).toBe("2026-12-24T01:00:00.000Z");
		expect((second.content[0] as { text: string }).text).toContain("cached 2026-12-24T01:00:00.000Z");

		currentMs += 60 * 1000;
		const refreshed = await tool.execute(
			"c3",
			{ host: "hpc-bio", refresh: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(run).toHaveBeenCalledTimes(2);
		expect(refreshed.details.cachedAt).toBeUndefined();

		currentMs += PROBE_CACHE_TTL_MS + 1;
		await tool.execute("c4", { host: "hpc-bio" }, undefined, undefined, {} as never);
		expect(run).toHaveBeenCalledTimes(3);
	});
});

describe("bio_environment security invariants (T-R4)", () => {
	it("enforces fail-closed remote approval, rejects illegal hosts, and blocks symlinked cache paths", async () => {
		const agentDir = makeTempDir("pi-lab-sec-");
		const outside = makeTempDir("pi-lab-outside-");
		const run = vi.fn(async () => ({
			stdout: "cpus\t8\n",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
		}));

		const allowedTool = makeBioEnvironmentTool({
			agentDir,
			hosts: async () => HOSTS,
			policy: async () => ({ action: "allow" }),
			run,
		});
		await expect(
			allowedTool.execute("s1", { host: "-oProxyCommand=id" }, undefined, undefined, {} as never),
		).rejects.toThrow(/invalid host/iu);
		await expect(
			allowedTool.execute("s1b", { host: "bad host;id" }, undefined, undefined, {} as never),
		).rejects.toThrow(/invalid host/iu);
		expect(run).not.toHaveBeenCalled();

		await allowedTool.execute("s2", { host: "hpc-bio" }, undefined, undefined, {} as never);
		const deniedTool = makeBioEnvironmentTool({
			agentDir,
			hosts: async () => HOSTS,
			policy: async () => ({ action: "deny", reason: "remote probe blocked" }),
			run,
		});
		await expect(
			deniedTool.execute("s3", { host: "hpc-bio" }, undefined, undefined, {} as never),
		).rejects.toThrow(/remote probe blocked|denied/iu);

		const symlinkAgentDir = makeTempDir("pi-lab-sym-");
		mkdirSync(join(symlinkAgentDir, "pi-lab-tools"), { recursive: true });
		writeFileSync(join(outside, "target.json"), "{}");
		symlinkSync(join(outside, "target.json"), join(symlinkAgentDir, "pi-lab-tools", "host-probe-cache.json"));
		const symTool = makeBioEnvironmentTool({
			agentDir: symlinkAgentDir,
			hosts: async () => HOSTS,
			policy: async () => ({ action: "allow" }),
			run,
		});
		await expect(
			symTool.execute("s4", { host: "hpc-bio" }, undefined, undefined, {} as never),
		).rejects.toThrow(/symlink/iu);
	});
});

describe("bio_environment registry and probe quoting hardening (T-R4)", () => {
	it("enforces 0o600 and symlink guards on bio-envs.json and quotes dynamic probe script args", async () => {
		const agentDir = makeTempDir("pi-lab-hardening-");
		const outside = makeTempDir("pi-lab-out2-");
		await saveRegistry(agentDir, { version: 1, envs: [] });
		expect(statSync(join(agentDir, "pi-lab-tools", "bio-envs.json")).mode & 0o777).toBe(0o600);

		const symRegDir = makeTempDir("pi-lab-symreg-");
		mkdirSync(join(symRegDir, "pi-lab-tools"), { recursive: true });
		writeFileSync(join(outside, "envs.json"), '{"version":1,"envs":[]}');
		symlinkSync(join(outside, "envs.json"), join(symRegDir, "pi-lab-tools", "bio-envs.json"));
		await expect(loadRegistry(symRegDir)).rejects.toThrow(/symlink/iu);
		await expect(saveRegistry(symRegDir, { version: 1, envs: [] })).rejects.toThrow(/symlink/iu);

		const injectedScript = buildRemoteProbeScript(
			{ "bad;id": ["--flag"] },
			["conda;id"],
			["docker$(id)"],
			["--query=$(id)"],
		);
		expect(injectedScript).toContain("'bad;id'");
		expect(injectedScript).toContain("'conda;id'");
		expect(injectedScript).toContain("'docker$(id)'");
		expect(injectedScript).toContain("'--query=$(id)'");
	});
});

describe("bio_environment cache resilience (T-R4)", () => {
	it("degrades on corrupt cache, skips caching timed-out probes, and preserves concurrent host cache writes", async () => {
		const agentDir = makeTempDir("pi-lab-cache-conc-");
		mkdirSync(join(agentDir, "pi-lab-tools"), { recursive: true });
		writeFileSync(
			join(agentDir, "pi-lab-tools", "host-probe-cache.json"),
			JSON.stringify({
				version: 1,
				hosts: { "hpc-bio": { cachedAt: "2026-12-24T00:00:00.000Z", env: null } },
			}),
		);
		const multiHosts: SshHostEntry[] = [...HOSTS, { alias: "hpc-gpu", displayName: "GPU HPC", kind: "ssh" }];
		let calls = 0;
		const run = vi.fn(async (args: string[]) => {
			calls += 1;
			if (calls === 1) {
				return { stdout: "cpus\t4\n", stderr: "", exitCode: 124, timedOut: true, truncated: false };
			}
			const hostArg = args.at(-2) ?? "";
			await new Promise((r) => setTimeout(r, hostArg === "hpc-bio" ? 25 : 5));
			return {
				stdout: `cpus\t${hostArg === "hpc-bio" ? 32 : 64}\n`,
				stderr: "",
				exitCode: 0,
				timedOut: false,
				truncated: false,
			};
		});
		const tool = makeBioEnvironmentTool({
			agentDir,
			hosts: async () => multiHosts,
			policy: async () => ({ action: "allow" }),
			run,
			now: () => Date.parse("2026-12-24T00:05:00.000Z"),
		});
		const partial = await tool.execute("p-timeout", { host: "hpc-bio" }, undefined, undefined, {} as never);
		expect(partial.details.cpus).toBe(4);
		await Promise.all([
			tool.execute("p-a", { host: "hpc-bio" }, undefined, undefined, {} as never),
			tool.execute("p-b", { host: "hpc-gpu" }, undefined, undefined, {} as never),
		]);
		expect(run).toHaveBeenCalledTimes(3);
		const hitA = await tool.execute("hit-a", { host: "hpc-bio" }, undefined, undefined, {} as never);
		const hitB = await tool.execute("hit-b", { host: "hpc-gpu" }, undefined, undefined, {} as never);
		expect(hitA.details.cpus).toBe(32);
		expect(hitB.details.cpus).toBe(64);
		expect(run).toHaveBeenCalledTimes(3);
	});

	it("F3: handles 128 KiB slash-heavy envinfo prefix linearly without ReDoS", () => {
		const slashBomb = `${"/".repeat(131_072)}x`;
		const t0 = Date.now();
		const parsed = parseRemoteProbeOutput(
			"hpc-bio",
			`envinfo\ta\tconda\t${slashBomb}\tsamtools\t\n`,
			{ samtools: ["--version"] },
			(v) => v,
			() => [],
		);
		expect(Date.now() - t0).toBeLessThan(2_000);
		expect(parsed.discoveredEnvs?.[0]?.prefix).toBeUndefined();
		expect(verifyArgv({ manager: "venv", name: "v1", prefix: "/opt/venv///" }, "python3")[0]).toBe(
			"/opt/venv/bin/python3",
		);
		expect(verifyArgv({ manager: "uv", name: "u1", prefix: "/opt/uv///" }, "python3")[0]).toBe(
			"/opt/uv/bin/python3",
		);
	});
});
