import { statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { onPath, run } from "./exec.js";
import {
	detectPlatform,
	formatPlatform,
	GPU_QUERY,
	type PlatformInfo,
	parseNvidiaSmi,
	parseUname,
} from "./platform.js";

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
	tools: Record<string, string | null>;
	envManager: string | null;
	condaEnvs: string[];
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

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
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
	const toolLines = Object.entries(BIO_TOOLS).map(
		([name, args]) =>
			`if command -v ${name} >/dev/null 2>&1; then printf 'tool\\t${name}\\t%s\\n' "$(${name} ${args.map(shellQuote).join(" ")} 2>&1 | head -n 5 | tr '\\n\\t' '  ')"; fi`,
	);
	return [
		...toolLines,
		`for m in ${ENV_MANAGERS.join(" ")}; do if command -v $m >/dev/null 2>&1; then printf 'manager\\t%s\\n' "$m"; [ "$m" != "uv" ] && $m env list 2>/dev/null | while IFS= read -r l; do printf 'env\\t%s\\n' "$l"; done; break; fi; done`,
		`for c in ${CONTAINER_RUNTIMES.join(" ")}; do command -v $c >/dev/null 2>&1 && printf 'container\\t%s\\n' "$c"; done`,
		`command -v sbatch >/dev/null 2>&1 && printf 'scheduler\\tslurm\\n'; command -v qsub >/dev/null 2>&1 && printf 'scheduler\\tpbs\\n'`,
		`printf 'cpus\\t%s\\n' "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"`,
		`awk '/MemTotal/{printf "memkb\\t%s\\n",$2} /MemAvailable/{printf "memfreekb\\t%s\\n",$2}' /proc/meminfo 2>/dev/null`,
		`df -Pk . 2>/dev/null | awk 'NR==2{printf "diskfreekb\\t%s\\n",$4}'`,
		`printf 'uname\\t%s\\n' "$(uname -srm 2>/dev/null)"`,
		`grep -qi microsoft /proc/version 2>/dev/null && printf 'wsl\\tinside\\n'`,
		`printf 'shell\\t%s\\n' "\${SHELL##*/}"`,
		`command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi ${GPU_QUERY.join(" ")} 2>/dev/null | while IFS= read -r l; do printf 'gpu\\t%s\\n' "$l"; done; true`,
	].join("\n");
}

export function parseRemoteProbe(host: string, output: string): BioEnvironment {
	const tools: Record<string, string | null> = Object.fromEntries(
		Object.keys(BIO_TOOLS).map((name) => [name, null]),
	);
	let envManager: string | null = null;
	const envLines: string[] = [];
	const containers: string[] = [];
	const schedulers: ("slurm" | "pbs")[] = [];
	let cpusValue: number | null = null;
	let memKb: number | null = null;
	let memFreeKb: number | null = null;
	let diskKb: number | null = null;
	let uname = "";
	let shell = "sh";
	let wsl: PlatformInfo["wsl"] = null;
	const gpuLines: string[] = [];
	for (const line of output.split(/\r?\n/u)) {
		const [key, a = "", b = ""] = line.split("\t");
		if (key === "tool" && a in tools) tools[a] = parseVersion(b);
		else if (key === "manager") envManager = a.trim() || null;
		else if (key === "env") envLines.push(a);
		else if (key === "container" && a) containers.push(a.trim());
		else if (key === "scheduler" && (a.trim() === "slurm" || a.trim() === "pbs"))
			schedulers.push(a.trim() as "slurm" | "pbs");
		else if (key === "cpus") cpusValue = Number(a) || null;
		else if (key === "memkb") memKb = Number(a) || null;
		else if (key === "memfreekb") memFreeKb = Number(a) || null;
		else if (key === "diskfreekb") diskKb = Number(a) || null;
		else if (key === "uname") uname = a;
		else if (key === "shell" && a.trim()) shell = a.trim();
		else if (key === "wsl") wsl = "inside";
		else if (key === "gpu") gpuLines.push([a, b].filter(Boolean).join("\t"));
	}
	const os = parseUname(uname);
	return {
		v: 1,
		where: "remote",
		host,
		...(os ? { platform: { ...os, shell, wsl, gpus: parseNvidiaSmi(gpuLines.join("\n")) } } : {}),
		tools,
		envManager,
		condaEnvs: parseCondaEnvs(envLines.join("\n")),
		containers,
		...(schedulers.length ? { schedulers } : {}),
		cpus: cpusValue,
		memoryGb: memKb === null ? null : round(memKb / 1024 ** 2),
		freeMemoryGb: memFreeKb === null ? null : round(memFreeKb / 1024 ** 2),
		freeDiskGb: diskKb === null ? null : round(diskKb / 1024 ** 2),
	};
}

export interface RegisteredEnvSummary {
	name: string;
	manager: string;
	tools: Record<string, string>;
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
		`Environment: ${env.where}${env.host ? ` (${env.host})` : ""}`,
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
						.map(
							(r) =>
								`${r.name} [${Object.keys(r.tools).slice(0, 8).join(", ")}]${r.verifiedAt ? ` verified ${r.verifiedAt.slice(0, 10)}` : ""}`,
						)
						.join("; ")}`,
				]
			: []),
		"Record the versions you actually use (they belong in the run record and the Methods section).",
	].join("\n");
}
