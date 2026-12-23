import { type PlatformInfo, parseNvidiaSmi, parseUname } from "./platform.js";

export interface DiscoveredEnv {
	name: string;
	manager: string;
	prefix?: string;
	tools: Record<string, string>;
	packages: string[];
}

export interface ParsedRemoteProbe {
	v: 1;
	where: "remote";
	host: string;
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

export const MAX_DISCOVERED_ENVS = 30;
export const TOOL_TIMEOUT_SECONDS = 2;

export const REMOTE_PATH_PREFIXES: readonly string[] = [
	"$HOME/miniforge3/bin $HOME/mambaforge/bin $HOME/miniconda3/bin $HOME/anaconda3/bin",
	"$HOME/.local/bin $HOME/.cargo/bin $HOME/.micromamba/bin",
	"/opt/conda/bin /opt/mambaforge/bin /opt/miniconda3/bin /usr/local/bin",
]
	.join(" ")
	.split(" ");

export const ENV_SCAN_BIN_TOOLS: readonly string[] =
	"Rscript python3 samtools STAR salmon minimap2 fastp bcftools bedtools seqkit iqtree2 nextflow snakemake".split(
		" ",
	);

export const R_BIO_PACKAGES: readonly string[] = [
	"limma DESeq2 edgeR Seurat SingleCellExperiment scater scran clusterProfiler ggplot2 ComplexHeatmap",
	"pheatmap survival survminer WGCNA fgsea GSVA maftools GenomicRanges BiocParallel tidyverse",
]
	.join(" ")
	.split(" ");

export const PYTHON_BIO_PACKAGES: readonly string[] = [
	"scanpy anndata scvi pydeseq2 gseapy biopython Bio pysam scipy",
	"scikit-learn sklearn statsmodels torch matplotlib seaborn polars pandas lifelines",
]
	.join(" ")
	.split(" ");

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

function normalizeEnvName(raw: string): string {
	return raw.trim().replace(/^\.+/u, "");
}

function normalizePackageName(pkg: string): string {
	if (pkg === "Bio") return "biopython";
	if (pkg === "sklearn") return "scikit-learn";
	return pkg;
}

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function stripTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

function sanitizePrefix(raw: string | undefined): string | undefined {
	const rawTrimmed = (raw ?? "").trim();
	if (!rawTrimmed || rawTrimmed.length > 1024) return undefined;
	const trimmed = stripTrailingSlashes(rawTrimmed);
	if (!trimmed || trimmed.length > 500 || trimmed.startsWith("-") || hasControlChars(trimmed)) {
		return undefined;
	}
	return trimmed.split(/[\\/]/u).includes("..") ? undefined : trimmed;
}

function buildEnvScanBlock(envManagers: readonly string[]): string[] {
	const binList = ENV_SCAN_BIN_TOOLS.map(shellQuote).join(" ");
	const rPkgList = R_BIO_PACKAGES.map(shellQuote).join(" ");
	const pyPkgList = PYTHON_BIO_PACKAGES.map(shellQuote).join(" ");
	const managersList = envManagers.map(shellQuote).join(" ");
	return [
		`_mgr=""`,
		`for m in ${managersList}; do if command -v "$m" >/dev/null 2>&1; then _mgr="$m"; printf 'manager\\t%s\\n' "$m"; break; fi; done`,
		`_seen=":"; _ec=0`,
		`_scan_env() { p="\${1%/}"; [ -n "$p" ] && [ -d "$p" ] || return 0; case "$p" in *[[:cntrl:]]*) return 0 ;; esac; case "$_seen" in *":$p:"*) return 0 ;; esac; [ "$_ec" -ge ${MAX_DISCOVERED_ENVS} ] && return 0; _seen="$_seen$p:"; _ec=$((_ec+1)); _en="\${p##*/}"; _em="\${_mgr:-conda}"; [ -f "$p/pyvenv.cfg" ] && _em="venv"; _et=""; for t in ${binList}; do [ -x "$p/bin/$t" ] && _et="\${_et:+$_et,}$t"; done; _ep=""; if [ -d "$p/lib/R/library" ]; then for pk in ${rPkgList}; do [ -d "$p/lib/R/library/$pk" ] && _ep="\${_ep:+$_ep,}$pk"; done; fi; for sp in "$p"/lib/python*/site-packages; do [ -d "$sp" ] || continue; for pk in ${pyPkgList}; do [ -e "$sp/$pk" ] && _ep="\${_ep:+$_ep,}$pk"; done; done; printf 'envinfo\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$_en" "$_em" "$p" "$_et" "$_ep"; }`,
		`if [ -r "$HOME/.conda/environments.txt" ]; then while IFS= read -r _l; do [ -n "$_l" ] && _scan_env "$_l"; done < "$HOME/.conda/environments.txt"; fi`,
		`for _root in "$HOME/miniforge3/envs" "$HOME/mambaforge/envs" "$HOME/miniconda3/envs" "$HOME/anaconda3/envs" "$HOME/.drone/envs" /opt/conda/envs /opt/mambaforge/envs /opt/miniconda3/envs; do [ -d "$_root" ] || continue; for _d in "$_root"/*; do _scan_env "$_d"; done; done`,
		`if [ -n "\${MAMBA_ROOT_PREFIX:-}" ] && [ -d "$MAMBA_ROOT_PREFIX/envs" ]; then for _d in "$MAMBA_ROOT_PREFIX/envs"/*; do _scan_env "$_d"; done; fi`,
		`[ -d "./.venv" ] && _scan_env "$(pwd)/.venv"`,
		`if [ "$_ec" -eq 0 ] && [ -n "$_mgr" ] && [ "$_mgr" != "uv" ]; then _t 4 "$_mgr" env list 2>/dev/null | while IFS= read -r l; do printf 'env\\t%s\\n' "$l"; done; fi`,
	];
}

export function buildRemoteProbeScript(
	bioTools: Record<string, string[]>,
	envManagers: readonly string[],
	containerRuntimes: readonly string[],
	gpuQuery: readonly string[],
): string {
	const pathItems = REMOTE_PATH_PREFIXES.map((p) => `"${p}"`).join(" ");
	const toolJobs = Object.entries(bioTools).map(([name, args]) => {
		const quotedName = shellQuote(name);
		const quotedArgs = args.map(shellQuote).join(" ");
		return `command -v ${quotedName} >/dev/null 2>&1 && _probe_tool ${quotedName}${quotedArgs ? ` ${quotedArgs}` : ""} &`;
	});
	const containerList = containerRuntimes.map(shellQuote).join(" ");
	const gpuArgs = gpuQuery.map(shellQuote).join(" ");
	return [
		`for _d in ${pathItems}; do [ -d "$_d" ] && case ":$PATH:" in *":$_d:"*) ;; *) PATH="$_d:$PATH" ;; esac; done; export PATH`,
		`if command -v timeout >/dev/null 2>&1; then _t() { s="$1"; shift; timeout "$s" "$@" 2>&1; }; else _t() { s="$1"; shift; "$@" 2>&1 & p=$!; (sleep "$s" & _sp=$!; trap 'kill "$_sp" 2>/dev/null; exit 0' TERM INT; wait "$_sp" 2>/dev/null; kill "$p" 2>/dev/null; sleep 1; kill -9 "$p" 2>/dev/null) >/dev/null 2>&1 & w=$!; wait "$p" 2>/dev/null; r=$?; kill "$w" 2>/dev/null; wait "$w" 2>/dev/null; return "$r"; }; fi`,
		`_probe_tool() { n="$1"; shift; o=$(_t ${TOOL_TIMEOUT_SECONDS} "$n" "$@" | head -n 5 | tr '\\n\\t' '  '); printf 'tool\\t%s\\t%s\\n' "$n" "\${o:-installed}"; }`,
		...toolJobs,
		...buildEnvScanBlock(envManagers),
		`for c in ${containerList}; do command -v "$c" >/dev/null 2>&1 && printf 'container\\t%s\\n' "$c"; done`,
		`command -v sbatch >/dev/null 2>&1 && printf 'scheduler\\tslurm\\n'; command -v qsub >/dev/null 2>&1 && printf 'scheduler\\tpbs\\n'`,
		`printf 'cpus\\t%s\\n' "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"`,
		`awk '/MemTotal/{printf "memkb\\t%s\\n",$2} /MemAvailable/{printf "memfreekb\\t%s\\n",$2}' /proc/meminfo 2>/dev/null`,
		`df -Pk . 2>/dev/null | awk 'NR==2{printf "diskfreekb\\t%s\\n",$4}'`,
		`printf 'uname\\t%s\\n' "$(uname -srm 2>/dev/null)"`,
		`grep -qi microsoft /proc/version 2>/dev/null && printf 'wsl\\tinside\\n'`,
		`printf 'shell\\t%s\\n' "\${SHELL##*/}"`,
		`command -v nvidia-smi >/dev/null 2>&1 && _t ${TOOL_TIMEOUT_SECONDS} nvidia-smi ${gpuArgs} 2>/dev/null | while IFS= read -r l; do printf 'gpu\\t%s\\n' "$l"; done`,
		`wait; true`,
	].join("\n");
}

function parseDiscoveredEnvLine(parts: string[]): DiscoveredEnv | null {
	const name = normalizeEnvName(parts[1] ?? "");
	if (!name || hasControlChars(name)) return null;
	const manager = (parts[2] ?? "").trim() || "conda";
	const prefix = sanitizePrefix(parts[3]);
	const tools: Record<string, string> = {};
	for (const t of (parts[4] ?? "").split(",")) {
		const trimmed = t.trim();
		if (trimmed) tools[trimmed] = "installed";
	}
	const packages: string[] = [];
	for (const p of (parts[5] ?? "").split(",")) {
		const trimmed = p.trim();
		if (!trimmed) continue;
		const normalized = normalizePackageName(trimmed);
		if (!packages.includes(normalized)) packages.push(normalized);
	}
	return { name, manager, ...(prefix ? { prefix } : {}), tools, packages };
}

export function parseRemoteProbeOutput(
	host: string,
	output: string,
	bioTools: Record<string, string[]>,
	parseVersionFn: (text: string) => string,
	parseCondaEnvsFn: (text: string) => string[],
): ParsedRemoteProbe {
	const tools: Record<string, string | null> = Object.fromEntries(
		Object.keys(bioTools).map((name) => [name, null]),
	);
	let envManager: string | null = null;
	const envLines: string[] = [];
	const discoveredEnvs: DiscoveredEnv[] = [];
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
		const parts = line.split("\t");
		const [key, a = "", b = ""] = parts;
		if (key === "tool" && a in tools) tools[a] = parseVersionFn(b);
		else if (key === "manager") envManager = a.trim() || null;
		else if (key === "env") envLines.push(a);
		else if (key === "envinfo") {
			const parsed = parseDiscoveredEnvLine(parts);
			if (parsed) discoveredEnvs.push(parsed);
		} else if (key === "container" && a) containers.push(a.trim());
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
	const condaEnvs = [
		...new Set([...discoveredEnvs.map((e) => e.name), ...parseCondaEnvsFn(envLines.join("\n"))]),
	].slice(0, 50);
	const os = parseUname(uname);
	return {
		v: 1,
		where: "remote",
		host,
		...(os ? { platform: { ...os, shell, wsl, gpus: parseNvidiaSmi(gpuLines.join("\n")) } } : {}),
		tools,
		envManager,
		condaEnvs,
		...(discoveredEnvs.length ? { discoveredEnvs } : {}),
		containers,
		...(schedulers.length ? { schedulers } : {}),
		cpus: cpusValue,
		memoryGb: memKb === null ? null : round(memKb / 1024 ** 2),
		freeMemoryGb: memFreeKb === null ? null : round(memFreeKb / 1024 ** 2),
		freeDiskGb: diskKb === null ? null : round(diskKb / 1024 ** 2),
	};
}
