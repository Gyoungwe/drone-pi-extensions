import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	buildProvisionPlan,
	provisionIsolatedEnv,
	resolveIsolatedEnvDir,
	sanitizeEnvName,
} from "../src/bio/env-provision.js";
import { formatEnvironment, parseRemoteProbe } from "../src/bio/environment.js";
import { makeEnvRegistryTool } from "../src/bio/registry-tool.js";
import { buildHpcJobTemplates, detectHpcCapabilities } from "../src/compute/hpc-scheduler.js";
import { planRnaseqExecution, preflightRnaseqExecution, routeComputeIntent } from "../src/compute/route.js";
import { makeComputeRouteTool } from "../src/compute/tool.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T812a", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T812a", prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("T812a: pins provisioned envs under <home>/.drone/envs/<name> and rejects traversal", async () => {
	const home = await makeTempDir("home-");
	expect(sanitizeEnvName("scrna-py311")).toBe("scrna-py311");
	expect(resolveIsolatedEnvDir("scrna-py311", home)).toBe(join(home, ".drone", "envs", "scrna-py311"));
	expect(() => resolveIsolatedEnvDir("../escape", home)).toThrow(/invalid environment name/iu);
	expect(() => resolveIsolatedEnvDir("-bad", home)).toThrow(/invalid environment name/iu);

	const uvPlan = buildProvisionPlan(
		{ envName: "scrna", manager: "uv", pythonVersion: "3.11", packages: ["scanpy", "anndata>=0.10"] },
		join(home, ".drone", "envs", "scrna"),
		"linux",
	);
	expect(uvPlan.steps[0]).toEqual(["uv", "venv", join(home, ".drone", "envs", "scrna"), "--python", "3.11"]);
	expect(uvPlan.steps[1]?.slice(0, 4)).toEqual(["uv", "pip", "install", "--python"]);

	const mambaPlan = buildProvisionPlan(
		{
			envName: "phylo",
			manager: "micromamba",
			pythonVersion: "3.11",
			packages: ["iqtree", "mafft"],
			channels: ["conda-forge", "bioconda"],
		},
		join(home, ".drone", "envs", "phylo"),
		"linux",
	);
	expect(mambaPlan.steps[0]).toEqual([
		"micromamba",
		"create",
		"-y",
		"-p",
		join(home, ".drone", "envs", "phylo"),
		"-c",
		"conda-forge",
		"-c",
		"bioconda",
		"python=3.11",
		"iqtree",
		"mafft",
	]);
});

it("gates first-time creation behind confirm and persists into bio-envs.json", async () => {
	const home = await makeTempDir("home-");
	const agentDir = await makeTempDir("agent-");
	const runProvision = vi.fn(async () => ({ code: 0, output: "ok" }));

	// Fail-closed when no confirm/UI is available
	const unconfirmed = makeEnvRegistryTool({ agentDir, home, runProvision });
	await expect(
		unconfirmed.execute(
			"prov-0",
			{ action: "provision", name: "sc-env", manager: "uv", packages: ["scanpy"] },
			undefined,
			undefined,
			{} as never,
		),
	).rejects.toThrow(/confirmation is required/iu);
	expect(runProvision).not.toHaveBeenCalled();

	const denied = makeEnvRegistryTool({ agentDir, home, confirm: vi.fn(async () => false), runProvision });
	await expect(
		denied.execute(
			"prov-1",
			{ action: "provision", name: "sc-env", manager: "uv", packages: ["scanpy"] },
			undefined,
			undefined,
			{} as never,
		),
	).rejects.toThrow(/cancelled by user/iu);
});

it("persists approved micromamba provision into bio-envs.json", async () => {
	const home = await makeTempDir("home-");
	const agentDir = await makeTempDir("agent-");
	const runProvision = vi.fn(async () => ({ code: 0, output: "ok" }));
	const confirm = vi.fn(async () => true);
	const approved = makeEnvRegistryTool({
		agentDir,
		home,
		confirm,
		runProvision,
		now: () => "2026-12-06T00:00:00.000Z",
	});
	const res = await approved.execute(
		"prov-2",
		{
			action: "provision",
			name: "sc-env",
			manager: "micromamba",
			pythonVersion: "3.11",
			packages: ["scanpy", "leidenalg"],
			channels: ["conda-forge", "bioconda"],
			purpose: "scRNA-seq analysis",
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(confirm).toHaveBeenCalledTimes(1);
	expect(runProvision).toHaveBeenCalledTimes(1);
	expect(res.details.envDir).toBe(join(home, ".drone", "envs", "sc-env"));
	expect(res.details.interpreterPath).toContain(join(".drone", "envs", "sc-env"));
	const listed = await approved.execute("list-1", { action: "list" }, undefined, undefined, {} as never);
	expect(listed.details.envs.some((e) => e.name === "sc-env" && e.manager === "micromamba")).toBe(true);
});

it("T812a: parses remote HPC schedulers in bio_environment while remaining read-only", () => {
	const env = parseRemoteProbe(
		"hpc-cluster",
		["container\tapptainer", "scheduler\tslurm", "cpus\t64", "memkb\t268435456"].join("\n"),
	);
	expect(env.containers).toEqual(["apptainer"]);
	expect(env.schedulers).toEqual(["slurm"]);
	expect(formatEnvironment(env)).toContain("HPC schedulers: slurm");
});

it("routes scrnaseq, sarek, snakemake, phylogenomics, and assembly with HPC templates", async () => {
	const scrna = routeComputeIntent({
		intent: "Run single-cell RNA-seq FASTQ quantification with nf-core/scrnaseq",
		samplesheet: "/data/sc.csv",
		profile: "apptainer,slurm",
	});
	expect(scrna?.pipelineId).toBe("scrnaseq");
	expect(scrna?.route.pipeline).toBe("nf-core/scrnaseq");

	const sarek = planRnaseqExecution({
		intent: "Run germline variant calling with nf-core/sarek",
		samplesheet: "/data/wgs.csv",
		hostAlias: "hpc-1",
		outdir: "results/sarek",
		profile: "singularity,pbs",
		resources: { cpus: 16, memoryBytes: 64 * 1024 ** 3, wallTimeSeconds: 7200 },
	});
	expect(sarek.pipelineId).toBe("sarek");
	expect(sarek.hpc?.scheduler).toBe("pbs");
	expect(sarek.hpc?.containerRuntime).toBe("singularity");
	expect(sarek.hpc?.dryRunCommand).toContain("-profile singularity");
	expect(sarek.hpc?.dryRunCommand).toContain("-preview");
	expect(sarek.hpc?.submitCommand).toContain("qsub");
	expect(sarek.hpc?.statusCommand).toContain("qstat");
	expect(sarek.hpc?.cancelCommand).toContain("qdel");

	const smk = preflightRnaseqExecution({
		intent: "Run Snakemake workflow for ATAC-seq",
		samplesheet: "/data/atac.csv",
		hostAlias: "hpc-1",
		outdir: "results/atac",
		hpcSchedulers: ["slurm"],
		containerRuntimes: ["apptainer"],
	});
	expect(smk.ok).toBe(true);
	expect(smk.pipelineId).toBe("snakemake");
	expect(smk.hpc?.dryRunCommand).toContain("snakemake --dry-run");
	expect(smk.hpc?.dryRunCommand).toContain("--use-singularity");
	expect(smk.hpc?.submitCommand).toContain("sbatch");
	expect(smk.hpc?.accountingCommand).toContain("sacct");
	expect(smk.hpc?.cancelCommand).toContain("scancel");
});

it("routes phylogenomics, assembly, and compute_route tool with Slurm/Apptainer templates", async () => {
	expect(
		routeComputeIntent({
			intent: "Run phylogenomics IQ-TREE and synteny pipeline",
			samplesheet: "/data/taxa.tsv",
		})?.pipelineId,
	).toBe("phylogenomics");
	expect(
		routeComputeIntent({
			intent: "Run de novo genome assembly with hifiasm",
			samplesheet: "/data/hifi.csv",
		})?.pipelineId,
	).toBe("assembly");

	const tool = makeComputeRouteTool();
	const routed = await tool.execute(
		"route-hpc",
		{
			intent: "Run nf-core/sarek somatic variant calling",
			samplesheet: "/data/tumor.csv",
			hostAlias: "hpc-slurm",
			outdir: "results/tumor",
			profile: "apptainer,slurm",
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(routed.details.preflight.ok).toBe(true);
	expect(routed.details.plan?.pipeline).toBe("nf-core/sarek");
	expect(routed.details.preflight.warnings.some((w) => w.includes("-profile apptainer"))).toBe(true);

	const caps = detectHpcCapabilities({ tools: { sbatch: "23.11" }, containers: ["apptainer"] });
	const tpl = buildHpcJobTemplates({
		jobName: "iqtree-run",
		engine: "cli",
		pipeline: "phylogenomics-iqtree",
		samplesheet: "/data/aln.fa",
		outdir: "results/tree",
		capabilities: caps,
	});
	expect(tpl.scriptTemplate).toContain("#SBATCH --job-name=iqtree-run");
	expect(tpl.dryRunCommand).toContain("apptainer exec");
});

it("T812a security: blocks CLI flag injection, symlink escapes under ~/.drone/envs, and HPC template injection", async () => {
	const home = await makeTempDir("sym-home-");
	const outside = await makeTempDir("sym-out-");
	const agentDir = await makeTempDir("sym-agent-");

	// Flag & shell metacharacter injection in packages / channels
	expect(() =>
		buildProvisionPlan(
			{ envName: "ok-env", manager: "uv", packages: ["--index-url=https://evil.example"] },
			join(home, ".drone", "envs", "ok-env"),
			"linux",
		),
	).toThrow(/invalid package specification/iu);
	expect(() =>
		buildProvisionPlan(
			{ envName: "ok-env", manager: "micromamba", packages: ["scanpy;whoami"] },
			join(home, ".drone", "envs", "ok-env"),
			"linux",
		),
	).toThrow(/invalid package specification/iu);
	expect(() =>
		buildProvisionPlan(
			{ envName: "ok-env", manager: "micromamba", packages: ["scanpy"], channels: ["-c"] },
			join(home, ".drone", "envs", "ok-env"),
			"linux",
		),
	).toThrow(/invalid conda channel/iu);

	// Symlink at ~/.drone/envs pointing outside home must be rejected before confirm or runner
	await mkdir(join(home, ".drone"), { recursive: true });
	await symlink(outside, join(home, ".drone", "envs"));
	const runProvision = vi.fn(async () => ({ code: 0, output: "ok" }));
	const confirm = vi.fn(async () => true);
	await expect(
		provisionIsolatedEnv(
			{ envName: "escape-env", manager: "uv", packages: ["scanpy"] },
			{ agentDir, home, confirm, runProvision },
		),
	).rejects.toThrow(/symlink/iu);
	expect(confirm).not.toHaveBeenCalled();
	expect(runProvision).not.toHaveBeenCalled();

	// HPC CLI pipeline & leading-dash jobName escaping
	const caps = detectHpcCapabilities({ tools: { sbatch: "23.11" }, containers: ["apptainer"] });
	const tpl = buildHpcJobTemplates({
		jobName: "--export=ALL;rm",
		engine: "cli",
		pipeline: "iqtree2; rm -rf /",
		samplesheet: "/data/my sheet.fa",
		capabilities: caps,
	});
	expect(tpl.dryRunCommand).toContain("'iqtree2; rm -rf /'");
	expect(tpl.dryRunCommand).toContain("'/data/my sheet.fa'");
	expect(tpl.submitCommand).toBe("sbatch --parsable export-ALL-rm.sbatch.sh");
	expect(tpl.scriptTemplate).toContain("#SBATCH --job-name=export-ALL-rm");
});
