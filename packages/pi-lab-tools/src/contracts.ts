/**
 * Public contracts and constants for @gyoungwe/pi-lab-tools.
 * Zero Pi SDK imports so both the extension entries and `dist/lib.mjs` can share these types.
 */

export const LAB_TOOLS_SSH_HOSTS_TOPIC = "pi-lab-tools:ssh-hosts/v1" as const;
export const LAB_TOOLS_SSH_ACTIVITY_TOPIC = "pi-lab-tools:ssh-activity/v1" as const;
export const LAB_TOOLS_REMOTE_POLICY_TOPIC = "pi-lab-tools:remote-policy/v1" as const;
export const LAB_TOOLS_TASK_UPDATED_TOPIC = "pi-lab-tools:task.updated/v1" as const;
export const LAB_TOOLS_TASK_REMOTE_TOPIC = "pi-lab-tools:task.remote/v1" as const;
export const RUN_ON_CUSTOM_TYPE = "drone-run-on-v1" as const;

export const DATA_COMPUTE_NAMESPACE = {
	name: "domain.data-compute",
	description:
		"Remote compute hosts, SSH execution, bioinformatics environments, and compute route planning (生信算力/远程SSH/后台任务)",
	aliases: ["生信", "算力", "远程", "slurm", "ssh", "conda", "任务"],
} as const;

export const BIO_DATABASES_NAMESPACE = {
	name: "domain.bio-databases",
	description:
		"Read-only queries against public biological databases (NCBI, GEO, UniProt, Ensembl, ENA) (生信数据库/基因蛋白检索)",
	aliases: ["生信数据库", "基因", "蛋白", "ncbi", "geo", "uniprot", "ensembl"],
} as const;

export const FIGURES_PRESENTATION_NAMESPACE = {
	name: "domain.figures-presentation",
	description: "Display local figures and image files in the chat UI",
} as const;

export interface EventBusLike {
	emit(channel: string, data: unknown): void;
}

/** Registered remote compute host entry returned by ssh_hosts or host event responders. */
export interface SshHostEntry {
	alias: string;
	displayName: string;
	kind: string;
	platform?: string;
	status?: string;
	endpoint?: string;
	port?: number;
	user?: string;
	cpuCores?: number;
	memoryTotalBytes?: number;
	diskUsedPercent?: number;
	lastActiveAt?: string;
	lastCommandPreview?: string;
}

/** Hardware and OS snapshot parsed from a read-only `ssh_probe` invocation. */
export interface SshProbeSnapshot {
	platform: string;
	os?: string;
	arch?: string;
	hostname?: string;
	cpuCores?: number;
	memoryTotalBytes?: number;
	memoryAvailableBytes?: number;
	diskTotalBytes?: number;
	diskAvailableBytes?: number;
	diskUsedPercent?: number;
	probedAt: string;
}

/** Event payload emitted on `pi-lab-tools:ssh-activity/v1` after `ssh` or `ssh_probe` runs. */
export interface SshActivityEvent {
	v: 1;
	alias: string;
	host: string;
	port: number;
	username?: string;
	kind: "exec" | "probe";
	status: "healthy" | "unreachable" | "error";
	commandPreview?: string;
	workdir?: string;
	exitCode: number | null;
	timedOut: boolean;
	observedAt: string;
	probe?: SshProbeSnapshot;
}

/** Event payload emitted on `pi-lab-tools:ssh-hosts/v1`. */
export interface SshHostsRequest {
	v: 1;
	claim: () => void;
	reply: (hosts: SshHostEntry[] | Promise<SshHostEntry[]>) => void;
}

/** Verdict returned by a remote command policy responder. */
export type RemoteCommandVerdict =
	| { action: "allow" }
	| { action: "deny"; reason?: string }
	| { action: "ask"; title?: string; reason?: string; sessionOnly?: boolean };

/** Event payload emitted on `pi-lab-tools:remote-policy/v1`. */
export interface RemotePolicyRequest {
	v: 1;
	tool: "ssh" | "bio_environment" | "bio_env_registry";
	command: string;
	host: string;
	cwd?: string;
	sessionId?: string;
	claim: () => void;
	reply: (verdict: RemoteCommandVerdict | Promise<RemoteCommandVerdict>) => void;
}

/** Structured details returned by `show_image`. */
export interface ShowImageDetails {
	v: 1;
	paths: string[];
	images: { data: string; mimeType: string }[];
}

export interface ResourceRequest {
	readonly cpus?: number;
	readonly memoryBytes?: number;
	readonly wallTimeSeconds?: number;
}

export interface ExecutionRoute {
	readonly version: 1;
	readonly routeId: "rnaseq";
	readonly intent: string;
	readonly workflow: "rnaseq";
	readonly pipeline: string;
	readonly inputStage: "fastq";
	readonly profile: string;
	readonly samplesheet: string;
	readonly genome?: string;
	readonly outdir?: string;
	readonly remoteWorkDir?: string;
	readonly strandedness?: "unstranded" | "forward" | "reverse";
}

export interface ComputeRouteToolDetails {
	readonly v: 1;
	readonly route?: ExecutionRoute;
	readonly plan?: {
		workflowId: string;
		pipeline: string;
		workflowSpecSha256: string;
		hostAlias: string;
		executionMode: string;
		resources: ResourceRequest | undefined;
	};
	readonly preflight: {
		ok: boolean;
		errors: readonly string[];
		warnings: readonly string[];
	};
}

export const ENV_MANAGER_VALUES = ["conda", "mamba", "micromamba", "uv", "venv", "system"] as const;
export type EnvManager = (typeof ENV_MANAGER_VALUES)[number];

export interface EnvRecord {
	name: string;
	/** "local" or a registered SSH host alias */
	host: string;
	manager: EnvManager | string;
	/** env prefix path when known */
	prefix?: string;
	/** tool -> version observed at the last verification */
	tools: Record<string, string>;
	packages?: string[];
	purpose?: string;
	/** e.g. "macos arm64", "linux x86_64" */
	platform?: string;
	createdAt: string;
	verifiedAt?: string;
	status: "ok" | "broken" | "unverified";
}

export interface EnvRegistry {
	version: 1;
	envs: EnvRecord[];
}

export type BackgroundTaskStatus = "running" | "completed" | "failed" | "cancelled";

export interface BackgroundTaskSummary {
	taskId: string;
	title: string;
	host: string;
	command: string;
	cwd: string;
	status: BackgroundTaskStatus;
	startedAt: string;
	finishedAt?: string;
	elapsedMs: number;
	exitCode?: number | null;
}

export interface BackgroundTaskEvent {
	v: 1;
	kind: "started" | "output" | "completed" | "failed" | "cancelled";
	taskId: string;
	title: string;
	host: string;
	status: BackgroundTaskStatus;
	startedAt: string;
	finishedAt?: string;
	elapsedMs: number;
	exitCode?: number | null;
	outputPreview?: string;
}

export interface TaskRemoteStartHandle {
	cancel?: () => Promise<void> | void;
	done?: Promise<{
		exitCode?: number | null;
		status?: "completed" | "failed" | "cancelled";
		output?: string;
	}>;
}

export interface TaskRemoteStartRequest {
	v: 1;
	taskId: string;
	title: string;
	host: string;
	command: string;
	cwd?: string;
	timeoutSeconds?: number;
	claim: () => void;
	reply: (handle: TaskRemoteStartHandle | Promise<TaskRemoteStartHandle>) => void;
}
