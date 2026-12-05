import type { ResourceRequest } from "../contracts.js";

export type HpcSchedulerKind = "slurm" | "pbs" | "none";
export type ContainerRuntimeKind = "apptainer" | "singularity" | "docker" | "none";

export interface HpcEnvironmentHint {
	readonly schedulers?: readonly ("slurm" | "pbs")[];
	readonly containers?: readonly string[];
	readonly tools?: Readonly<Record<string, string | null>>;
	readonly profile?: string;
}

export interface HpcDetectedCapabilities {
	readonly scheduler: HpcSchedulerKind;
	readonly containerRuntime: ContainerRuntimeKind;
	readonly containerProfile: string | null;
	readonly isHpc: boolean;
}

export interface HpcDryRunInput {
	readonly engine: "nextflow" | "snakemake" | "cli";
	readonly pipeline: string;
	readonly revision?: string;
	readonly samplesheet?: string;
	readonly outdir?: string;
	readonly genome?: string;
	readonly containerRuntime: ContainerRuntimeKind;
	readonly cpus?: number;
}

export interface HpcJobTemplates {
	readonly scheduler: HpcSchedulerKind;
	readonly containerRuntime: ContainerRuntimeKind;
	readonly containerProfile: string | null;
	readonly dryRunCommand: string;
	readonly submitCommand?: string;
	readonly statusCommand?: string;
	readonly accountingCommand?: string;
	readonly cancelCommand?: string;
	readonly scriptTemplate?: string;
}

function shellQuote(value: string): string {
	return /^[A-Za-z0-9._\-/:=@+]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function positiveInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback;
}

function formatWallTime(seconds: number): string {
	const safe = positiveInt(seconds, 4 * 3600);
	const hrs = Math.floor(safe / 3600);
	const mins = Math.floor((safe % 3600) / 60);
	const secs = safe % 60;
	return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatMemoryGb(bytes: number): string {
	const safe = typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : 32 * 1024 ** 3;
	const gb = Math.max(1, Math.ceil(safe / 1024 ** 3));
	return `${gb}G`;
}

/** Detect HPC scheduler (`slurm` / `pbs`) and container runtime (`apptainer` / `singularity` / `docker`). */
export function detectHpcCapabilities(hint: HpcEnvironmentHint = {}): HpcDetectedCapabilities {
	const profileTokens = new Set(
		(hint.profile ?? "")
			.toLowerCase()
			.split(/[,\s+]+/u)
			.filter(Boolean),
	);
	const schedulers = new Set<string>(hint.schedulers ?? []);
	if (hint.tools?.sbatch) schedulers.add("slurm");
	if (hint.tools?.qsub) schedulers.add("pbs");
	if (profileTokens.has("slurm")) schedulers.add("slurm");
	if (profileTokens.has("pbs") || profileTokens.has("pbspro")) schedulers.add("pbs");

	const containers = new Set<string>((hint.containers ?? []).map((c) => c.toLowerCase()));
	if (profileTokens.has("apptainer")) containers.add("apptainer");
	if (profileTokens.has("singularity")) containers.add("singularity");
	if (profileTokens.has("docker")) containers.add("docker");

	const scheduler: HpcSchedulerKind = schedulers.has("slurm")
		? "slurm"
		: schedulers.has("pbs")
			? "pbs"
			: "none";
	const containerRuntime: ContainerRuntimeKind = containers.has("apptainer")
		? "apptainer"
		: containers.has("singularity")
			? "singularity"
			: containers.has("docker")
				? "docker"
				: "none";
	const containerProfile = containerRuntime === "none" ? null : containerRuntime;
	const isHpc =
		scheduler !== "none" || containerRuntime === "apptainer" || containerRuntime === "singularity";
	return { scheduler, containerRuntime, containerProfile, isHpc };
}

/** Build a container-aware Nextflow `-preview` or Snakemake `--dry-run` preflight command. */
export function buildDryRunCommand(input: HpcDryRunInput): string {
	if (input.engine === "nextflow") {
		const parts = ["nextflow", "run", shellQuote(input.pipeline)];
		if (input.revision) parts.push("-r", shellQuote(input.revision));
		if (input.containerRuntime !== "none") parts.push("-profile", input.containerRuntime);
		if (input.samplesheet) parts.push("--input", shellQuote(input.samplesheet));
		if (input.outdir) parts.push("--outdir", shellQuote(input.outdir));
		if (input.genome) parts.push("--genome", shellQuote(input.genome));
		parts.push("-preview");
		return parts.join(" ");
	}
	if (input.engine === "snakemake") {
		const parts = ["snakemake", "--dry-run", "--cores", String(positiveInt(input.cpus, 4))];
		if (input.containerRuntime === "apptainer" || input.containerRuntime === "singularity") {
			parts.push("--use-singularity");
		}
		if (input.samplesheet) parts.push("--config", `samplesheet=${shellQuote(input.samplesheet)}`);
		if (input.outdir) parts.push("--directory", shellQuote(input.outdir));
		return parts.join(" ");
	}
	const prefix =
		input.containerRuntime === "apptainer" || input.containerRuntime === "singularity"
			? `${input.containerRuntime} exec`
			: "";
	const target = `${shellQuote(input.pipeline)}${input.samplesheet ? ` --input ${shellQuote(input.samplesheet)}` : ""}${input.outdir ? ` --outdir ${shellQuote(input.outdir)}` : ""} --dry-run`;
	return prefix ? `${prefix} ${target}` : target;
}

function buildSlurmScript(
	jobName: string,
	command: string,
	resources?: ResourceRequest,
	workDir?: string,
): string {
	const cpus = positiveInt(resources?.cpus, 8);
	const mem = formatMemoryGb(resources?.memoryBytes ?? 32 * 1024 ** 3);
	const wall = formatWallTime(resources?.wallTimeSeconds ?? 4 * 3600);
	return [
		"#!/usr/bin/env bash",
		`#SBATCH --job-name=${jobName}`,
		`#SBATCH --cpus-per-task=${cpus}`,
		`#SBATCH --mem=${mem}`,
		`#SBATCH --time=${wall}`,
		`#SBATCH --output=${jobName}-%j.out`,
		`#SBATCH --error=${jobName}-%j.err`,
		"set -euo pipefail",
		...(workDir ? [`cd ${shellQuote(workDir)}`] : []),
		command,
	].join("\n");
}

function buildPbsScript(
	jobName: string,
	command: string,
	resources?: ResourceRequest,
	workDir?: string,
): string {
	const cpus = positiveInt(resources?.cpus, 8);
	const mem = formatMemoryGb(resources?.memoryBytes ?? 32 * 1024 ** 3);
	const wall = formatWallTime(resources?.wallTimeSeconds ?? 4 * 3600);
	return [
		"#!/usr/bin/env bash",
		`#PBS -N ${jobName}`,
		`#PBS -l select=1:ncpus=${cpus}:mem=${mem}`,
		`#PBS -l walltime=${wall}`,
		`#PBS -o ${jobName}.out`,
		`#PBS -e ${jobName}.err`,
		"set -euo pipefail",
		...(workDir ? [`cd ${shellQuote(workDir)}`] : []),
		command,
	].join("\n");
}

/** Generate container-aware dry-run plus Slurm/PBS submit, poll, accounting, and cancel templates. */
export function buildHpcJobTemplates(input: {
	readonly jobName: string;
	readonly engine: "nextflow" | "snakemake" | "cli";
	readonly pipeline: string;
	readonly revision?: string;
	readonly samplesheet?: string;
	readonly outdir?: string;
	readonly genome?: string;
	readonly resources?: ResourceRequest;
	readonly workDir?: string;
	readonly capabilities: HpcDetectedCapabilities;
}): HpcJobTemplates {
	const safeJobName =
		input.jobName
			.replaceAll(/[^A-Za-z0-9._-]/gu, "-")
			.replace(/^[^A-Za-z0-9]+/u, "")
			.slice(0, 48) || "bio-job";
	const dryRunCommand = buildDryRunCommand({
		engine: input.engine,
		pipeline: input.pipeline,
		revision: input.revision,
		samplesheet: input.samplesheet,
		outdir: input.outdir,
		genome: input.genome,
		containerRuntime: input.capabilities.containerRuntime,
		cpus: input.resources?.cpus,
	});
	const runCommand = dryRunCommand.replace(/\s+-preview$/u, "").replace(/\s+--dry-run\b/u, "");

	if (input.capabilities.scheduler === "slurm") {
		const scriptName = `${safeJobName}.sbatch.sh`;
		return {
			scheduler: "slurm",
			containerRuntime: input.capabilities.containerRuntime,
			containerProfile: input.capabilities.containerProfile,
			dryRunCommand,
			submitCommand: `sbatch --parsable ${scriptName}`,
			statusCommand: 'squeue -j "$JOB_ID" -o "%i %T %M %R" --noheader',
			accountingCommand: 'sacct -j "$JOB_ID" --format=JobID,JobName,State,Elapsed,MaxRSS,ExitCode -n -P',
			cancelCommand: 'scancel "$JOB_ID"',
			scriptTemplate: buildSlurmScript(safeJobName, runCommand, input.resources, input.workDir),
		};
	}

	if (input.capabilities.scheduler === "pbs") {
		const scriptName = `${safeJobName}.pbs.sh`;
		return {
			scheduler: "pbs",
			containerRuntime: input.capabilities.containerRuntime,
			containerProfile: input.capabilities.containerProfile,
			dryRunCommand,
			submitCommand: `qsub ${scriptName}`,
			statusCommand: 'qstat -f "$JOB_ID"',
			cancelCommand: 'qdel "$JOB_ID"',
			scriptTemplate: buildPbsScript(safeJobName, runCommand, input.resources, input.workDir),
		};
	}

	return {
		scheduler: "none",
		containerRuntime: input.capabilities.containerRuntime,
		containerProfile: input.capabilities.containerProfile,
		dryRunCommand,
	};
}
