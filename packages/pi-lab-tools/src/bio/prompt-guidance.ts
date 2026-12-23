import { platformLine } from "./platform.js";

export type RunOn = "auto" | "local" | { host: string };

export const ENVIRONMENT_WORKFLOW =
	"Analysis environments: bio_environment (platform, tools, registered envs) -> bio_env_registry find + verify to reuse -> only if none, create with mamba/conda/uv/venv -> bio_env_registry record -> run inside the env. Remote: same steps with host=<alias> (each SSH connection requires approval).";

export const SSH_TRANSFER_GUIDANCE =
	"Remote file transfer: prefer ssh_upload / ssh_download to transfer scripts, data, and figures directly instead of Base64 or inline heredocs.";

/** Tools whose activation signals an active compute, SSH, or bioinformatics execution turn. */
export const LAB_TOOLS_COMPUTE_TOOL_NAMES = new Set<string>([
	"ssh",
	"ssh_upload",
	"ssh_download",
	"ssh_probe",
	"ssh_hosts",
	"direct_job",
	"compute_route",
	"bio_environment",
	"bio_env_registry",
	"omics_fetch",
	"task_start",
	"task_cancel",
	"task_list",
	"task_read",
]);

const COMPUTE_INTENT_ASCII_RE =
	/\b(?:ssh|ssh_upload|ssh_download|ssh_probe|ssh_hosts|scp|rsync|sftp|slurm|sbatch|squeue|scancel|pbs|qsub|lsf|bsub|hpc|gpu|gpus|cuda|nvidia-smi|docker|singularity|apptainer|nextflow|snakemake|nf-core|conda|mamba|micromamba|venv|pip|uv|bash|shell|zsh|powershell|terminal|tmux|screen|nohup|fastq|fq\.gz|bam|cram|vcf|bcf|samtools|bcftools|vcftools|seqkit|fastqc|hisat2|salmon|kallisto|bowtie2|bwa|minimap2|deseq2|edger|seurat|scanpy|anndata|h5ad|samplesheet|python3?|rscript|script|scripts|pipeline|workflow|notebook|direct_job|compute_route|bio_environment|bio_env_registry|omics_fetch|run-on|cluster|server|workstation|upload|download)\b/iu;

const COMPUTE_FILE_EXT_RE =
	/(?:^|[\s'"`(/\\])[^\s'"`(/\\]+\.(?:py|r|sh|bash|zsh|nf|smk|fastq|fq|bam|cram|vcf|bcf|h5ad|csv|tsv)(?:\.gz)?(?:$|[\s'"`),;:])/iu;

const COMPUTE_INTENT_CJK_RE =
	/(?:远程|服务器|集群|算力|计算节点|节点|显卡|终端|命令行|上传|下载|直传|传输文件|作业|队列|容器|环境配置|配置环境|安装工具|生信分析|分析流程|流水线|跑流程|跑一下|运行脚本|执行脚本|写脚本|写代码|运行代码|执行代码|调试代码|脚本|画图脚本|绘图脚本)/u;

export interface LabToolsGuidanceInput {
	runOn: RunOn;
	prompt?: string;
	selectedTools?: readonly string[];
	alreadyActive?: boolean;
}

export function placementGuidance(value: RunOn): string {
	if (value === "local")
		return "Execution placement: the user chose LOCAL. Run analyses on this machine; do not move work to a remote host unless the user asks.";
	if (typeof value === "object")
		return `Execution placement: the user chose the remote host "${value.host}". Run heavy analyses there over SSH (each connection needs approval) and keep data on that host; only small results come back.`;
	return [
		"Execution placement (auto): before a heavy analysis, call bio_environment for this machine and, if useful, for registered hosts (ssh_hosts), then decide where to run and say why in one line.",
		"Prefer local when the needed tools are installed and the job fits local CPUs, RAM, and disk.",
		"Prefer a remote host when a required tool exists only there, the data already lives there, or the job needs more resources.",
		"The user can fix the choice with /run-on local, /run-on <host>, or /run-on auto.",
	].join(" ");
}

/** Return true when `<pi-lab-tools>` compute/SSH guidance should be injected for the current turn. */
export function shouldInjectLabToolsGuidance(input: LabToolsGuidanceInput): boolean {
	if (input.alreadyActive) return true;
	if (input.runOn !== "auto") return true;
	if (input.selectedTools?.some((name) => LAB_TOOLS_COMPUTE_TOOL_NAMES.has(name))) {
		return true;
	}
	const prompt = input.prompt?.trim();
	if (!prompt) return false;
	return (
		COMPUTE_INTENT_ASCII_RE.test(prompt) ||
		COMPUTE_FILE_EXT_RE.test(prompt) ||
		COMPUTE_INTENT_CJK_RE.test(prompt)
	);
}

/** Build the complete `<pi-lab-tools>` system prompt section for compute/SSH/analysis turns. */
export function buildLabToolsPromptSection(
	runOn: RunOn,
	platform: string = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return [placementGuidance(runOn), platformLine(platform, env), ENVIRONMENT_WORKFLOW, SSH_TRANSFER_GUIDANCE]
		.filter(Boolean)
		.join("\n\n");
}
