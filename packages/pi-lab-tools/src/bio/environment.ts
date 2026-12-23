import { statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { onPath, run } from "./exec.js";
import { detectPlatform, formatPlatform, GPU_QUERY, type PlatformInfo } from "./platform.js";
import { buildRemoteProbeScript, type DiscoveredEnv, parseRemoteProbeOutput } from "./remote-probe.js";

export type { DiscoveredEnv };

export const BIO_TOOLS: Record<string, string[]> = {
	samtools: ["--version"],
	bcftools: ["--version"],
	bedtools: ["--version"],
	seqkit: ["version"],
	fastp: ["--version"],
	bwa: [],
	"bwa-mem2": ["version"],
	minimap2: ["--version"],
	hisat2: ["--version"],
	STAR: ["--version"],
	salmon: ["--version"],
	featureCounts: ["-v"],
	gatk: ["--version"],
	blastn: ["-version"],
	diamond: ["version"],
	hmmsearch: ["-h"],
	mafft: ["--version"],
	trimal: ["--version"],
	iqtree2: ["--version"],
	iqtree: ["--version"],
	iqtree3: ["--version"],
	FastTree: [],
	fasttree: [],
	"raxml-ng": ["--version"],
	muscle: ["-version"],
	clustalo: ["--version"],
	busco: ["--version"],
	orthofinder: ["-h"],
	nextflow: ["-version"],
	snakemake: ["--version"],
	Rscript: ["--version"],
	python3: ["--version"],
};

export const ENV_MANAGERS = ["mamba", "micromamba", "conda", "uv"];
export const CONTAINER_RUNTIMES = ["apptainer", "singularity", "docker"];
export const HPC_SCHEDULER_BINS: Record<"slurm" | "pbs", string> = {
	slurm: "sbatch",
	pbs: "qsub",
};

export interface BioEnvironment {
	v: 1;
	where: "local" | "remote";
	host?: string;
	cachedAt?: string;
	tools: Record<string, string | null>;
	envManager: string | null;
	condaEnvs: string[];
	discoveredEnvs?: DiscoveredEnv[];
	containers: string[];
	schedulers?: ("slurm" | "pbs")[];
	cpus: number | null;
	memoryGb: number | null;
	freeMemoryGb: number | null;
	freeDiskGb: number | null;
	platform?: PlatformInfo;
}

const VERSION = /\d+\.\d+(?:\.\d+)*[A-Za-z]?(?:[-+][0-9A-Za-z][0-9A-Za-z.]*)?/u;

export function parseVersion(output: string): string {
	return VERSION.exec(output)?.[0] ?? "installed";
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

export function parseCondaEnvs(text: string): string[] {
	const names: string[] = [];
	for (const line of text.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		if (/^Name\s+Active\s+Path$/u.test(trimmed) || /^[─━\-=\s]+$/u.test(trimmed)) continue;
		const first = trimmed.split(/\s+/u)[0] ?? "";
		const name = first.startsWith("/") || /^[A-Za-z]:\\/u.test(first) ? first.split(/[\\/]/u).pop() : first;
		if (name && name !== "*" && !names.includes(name)) names.push(name);
	}
	return names.slice(0, 50);
}

export async function probeLocal(cwd: string): Promise<BioEnvironment> {
	const tools: Record<string, string | null> = {};
	await Promise.all(
		Object.entries(BIO_TOOLS).map(async ([name, args]) => {
			const full = await onPath(name);
			tools[name] = full ? parseVersion(await run(full, args)) : null;
		}),
	);
	let envManager: string | null = null;
	let condaEnvs: string[] = [];
	for (const manager of ENV_MANAGERS) {
		const full = await onPath(manager);
		if (!full) continue;
		envManager = manager;
		if (manager !== "uv") condaEnvs = parseCondaEnvs(await run(full, ["env", "list"], 10_000));
		break;
	}
	const containers: string[] = [];
	for (const runtime of CONTAINER_RUNTIMES) if (await onPath(runtime)) containers.push(runtime);
	const schedulers: ("slurm" | "pbs")[] = [];
	for (const [kind, bin] of Object.entries(HPC_SCHEDULER_BINS) as Array<["slurm" | "pbs", string]>) {
		if (await onPath(bin)) schedulers.push(kind);
	}
	let freeDiskGb: number | null = null;
	try {
		const disk = await statfs(cwd);
		freeDiskGb = round((disk.bavail * disk.bsize) / 1024 ** 3);
	} catch {
		// Disk stats unavailable.
	}
	const platform = await detectPlatform().catch(() => undefined);
	return {
		v: 1,
		where: "local",
		...(platform ? { platform } : {}),
		tools,
		envManager,
		condaEnvs,
		containers,
		...(schedulers.length ? { schedulers } : {}),
		cpus: cpus().length,
		memoryGb: round(totalmem() / 1024 ** 3),
		freeMemoryGb: round(freemem() / 1024 ** 3),
		freeDiskGb,
	};
}

export function remoteProbeScript(): string {
	return buildRemoteProbeScript(BIO_TOOLS, ENV_MANAGERS, CONTAINER_RUNTIMES, GPU_QUERY);
}

export function parseRemoteProbe(host: string, output: string): BioEnvironment {
	return parseRemoteProbeOutput(host, output, BIO_TOOLS, parseVersion, parseCondaEnvs);
}

export interface RegisteredEnvSummary {
	name: string;
	manager: string;
	tools: Record<string, string>;
	packages?: string[];
	verifiedAt?: string;
}

export function formatEnvironment(
	env: BioEnvironment,
	registered: readonly RegisteredEnvSummary[] = [],
): string {
	const installed = Object.entries(env.tools).filter(([, version]) => version);
	const missing = Object.entries(env.tools)
		.filter(([, version]) => !version)
		.map(([name]) => name);
	return [
		`Environment: ${env.where}${env.host ? ` (${env.host})` : ""}${env.cachedAt ? ` [cached ${env.cachedAt}]` : ""}`,
		...(env.platform ? [formatPlatform(env.platform)] : []),
		`Resources: ${env.cpus ?? "?"} CPUs, ${env.memoryGb ?? "?"} GB RAM (${env.freeMemoryGb ?? "?"} GB free), ${env.freeDiskGb ?? "?"} GB free disk in the working directory`,
		`Environment manager: ${env.envManager ?? "none"}${env.condaEnvs.length ? `; envs: ${env.condaEnvs.join(", ")}` : ""}`,
		`Containers: ${env.containers.length ? env.containers.join(", ") : "none"}`,
		...(env.schedulers?.length ? [`HPC schedulers: ${env.schedulers.join(", ")}`] : []),
		`Installed tools: ${installed.length ? installed.map(([name, version]) => `${name} ${version}`).join(", ") : "none of the common bioinformatics tools"}`,
		`Not found: ${missing.join(", ") || "-"}`,
		...(registered.length
			? [
					`Registered analysis environments here (reuse before creating; verify with bio_env_registry): ${registered
						.map((r) => {
							const items = [...Object.keys(r.tools), ...(r.packages ?? [])].slice(0, 8).join(", ");
							return `${r.name} [${items}]${r.verifiedAt ? ` verified ${r.verifiedAt.slice(0, 10)}` : ""}`;
						})
						.join("; ")}`,
				]
			: []),
		"Record the versions you actually use (they belong in the run record and the Methods section).",
	].join("\n");
}
