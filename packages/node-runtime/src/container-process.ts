import { spawn } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SandboxLanguage, SandboxRunOutput, SandboxRunRequest } from "./execution-types.js";

/** Process seam kept injectable for deterministic tests without replacing production execution. */
export type ContainerProcess = (
	command: string,
	args: readonly string[],
	options: { cwd?: string },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface ContainerSandboxOptions {
	/** Project root used to resolve the project-relative runs directory. */
	readonly projectRoot: string;
	/** Runtime executable. When omitted, Docker then Podman are probed. */
	readonly runtime?: "docker" | "podman";
	readonly pythonImage?: string;
	readonly rImage?: string;
	readonly maxPids?: number;
	readonly memoryBytes?: number;
	readonly cpus?: number;
	readonly tmpfsBytes?: number;
	/** Optional process seam for runtime probing tests; production uses child_process.spawn. */
	readonly process?: ContainerProcess;
	/** Isolated test seam only; production uses the fixed same-user reservation directory. */
	readonly reservationDirectory?: string;
}

export const DEFAULT_IMAGES: Record<SandboxLanguage, string> = {
	python: "python:3.12-slim",
	r: "r-base:4.4.2",
};
export const DEFAULT_MAX_PIDS = 128;
export const DEFAULT_MEMORY_BYTES = 1_073_741_824;
export const DEFAULT_CPUS = 2;
export const DEFAULT_TMPFS_BYTES = 134_217_728;

export function outputKind(text: string): SandboxRunOutput["contentKind"] {
	const lines = text.split(/\r?\n/);
	if (lines.every((line) => !line || line.startsWith("[summary]"))) return "summary";
	if (lines.every((line) => !line || line.startsWith("[plot]"))) return "plot";
	return "raw";
}

export function boundedUtf8(text: string, maximum: number): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= maximum) return text;
	let end = maximum;
	while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1;
	return bytes.subarray(0, end).toString("utf8");
}

export function commandProcess(): ContainerProcess {
	return (command, args, options) =>
		new Promise((resolveResult, reject) => {
			const child = spawn(command, [...args], {
				cwd: options.cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (value: string) => {
				stdout += value;
			});
			child.stderr.on("data", (value: string) => {
				stderr += value;
			});
			child.once("error", reject);
			child.once("close", (exitCode) => resolveResult({ exitCode: exitCode ?? 1, stdout, stderr }));
		});
}

async function commandExists(runtime: string, processRunner: ContainerProcess): Promise<boolean> {
	try {
		const result = await processRunner(runtime, ["version", "--format", "{{.Server.Version}}"], {});
		return result.exitCode === 0;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Probe Docker/Podman without treating a missing daemon as a working kernel. */
export async function detectContainerRuntime(
	requested: ContainerSandboxOptions["runtime"],
	processRunner: ContainerProcess = commandProcess(),
): Promise<"docker" | "podman" | undefined> {
	if (requested) return (await commandExists(requested, processRunner)) ? requested : undefined;
	for (const runtime of ["docker", "podman"] as const) {
		if (await commandExists(runtime, processRunner)) return runtime;
	}
	return undefined;
}

/**
 * `--mount` is a CSV list, so a comma or quote in the bind source would add fields: a later
 * `src=` wins and could bind any host path. Such paths are refused rather than quoted, because
 * Podman splits on commas without honouring CSV quotes.
 */
function assertMountSource(path: string): void {
	if ([...path].some((char) => char === "," || char === '"' || char.charCodeAt(0) < 0x20))
		throw new Error("container run directory cannot contain commas, quotes or control characters");
}

function projectRunsPath(projectRoot: string, runDirectory: string): string {
	assertMountSource(runDirectory);
	if (
		isAbsolute(runDirectory) ||
		runDirectory.includes("\\") ||
		runDirectory.split("/").some((part) => !part || part === "." || part === "..")
	)
		throw new Error("run directory must be relative");
	const root = resolve(projectRoot);
	const candidate = resolve(root, runDirectory);
	const relativePath = relative(root, candidate).replaceAll("\\", "/");
	if (
		!relativePath ||
		relativePath === ".." ||
		relativePath.startsWith("../") ||
		!relativePath.startsWith("runs/")
	)
		throw new Error("container runner writes are restricted to project runs");
	return candidate;
}

function imageFor(options: ContainerSandboxOptions, language: SandboxLanguage): string {
	const image =
		language === "python"
			? (options.pythonImage ?? DEFAULT_IMAGES.python)
			: (options.rImage ?? DEFAULT_IMAGES.r);
	if (
		!image ||
		image.length > 256 ||
		/\s/.test(image) ||
		image.includes(String.fromCharCode(0)) ||
		image.startsWith("-")
	)
		throw new Error("invalid container image");
	return image;
}

/** Build the exact argv passed to Docker/Podman for host-side contract tests. */
export function buildContainerSandboxArgv(
	request: SandboxRunRequest,
	canonicalRunDirectory: string,
	options: ContainerSandboxOptions & {
		readonly maxPids: number;
		readonly memoryBytes: number;
		readonly cpus: number;
		readonly tmpfsBytes: number;
	},
): readonly string[] {
	assertMountSource(canonicalRunDirectory);
	const image = imageFor(options, request.language);
	const command =
		request.language === "python"
			? ["python", "-I", "-c", request.code]
			: ["Rscript", "--vanilla", "-e", request.code];
	return [
		"run",
		"--rm",
		"--pull=never",
		"--network",
		"none",
		"--read-only",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--pids-limit",
		String(options.maxPids),
		"--memory",
		String(options.memoryBytes),
		"--cpus",
		String(options.cpus),
		"--tmpfs",
		`/tmp:rw,noexec,nosuid,nodev,size=${options.tmpfsBytes}`,
		"--mount",
		`type=bind,src=${canonicalRunDirectory},dst=/workspace/runs`,
		"--workdir",
		"/workspace/runs",
		image,
		...command,
	];
}

/** Validate/create only the canonical workspace's runs descendants, before accepting execution. */
export async function prepareSandboxRunDirectory(
	projectRoot: string,
	runDirectory: string,
	signal?: AbortSignal,
): Promise<string> {
	const hostRunDirectory = projectRunsPath(projectRoot, runDirectory);
	const canonicalProject = await realpath(projectRoot);
	if (canonicalProject !== projectRoot)
		throw new Error("Container workspace root changed or contains a symlink");
	let canonicalRun = canonicalProject;
	for (const part of relative(canonicalProject, hostRunDirectory).split(/[\\/]/)) {
		signal?.throwIfAborted();
		canonicalRun = resolve(canonicalRun, part);
		try {
			await mkdir(canonicalRun);
		} catch (error) {
			// Concurrent accepted executions may create their common runs parent first.
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const entry = await lstat(canonicalRun);
		if (entry.isSymbolicLink() || !entry.isDirectory() || (await realpath(canonicalRun)) !== canonicalRun)
			throw new Error("Container run directory contains a symlink or is not a directory");
	}
	return canonicalRun;
}

/** Resolve only configured language defaults that are already cached; never pull or enumerate images. */
export async function describeContainerExecution(
	options: Pick<ContainerSandboxOptions, "runtime" | "process" | "pythonImage" | "rImage"> = {},
): Promise<{ runtime?: "docker" | "podman"; images: Partial<Record<SandboxLanguage, string>> }> {
	const processRunner = options.process ?? commandProcess();
	const runtime = await detectContainerRuntime(options.runtime, processRunner);
	const images: Partial<Record<SandboxLanguage, string>> = {};
	if (!runtime) return { images };
	for (const language of ["python", "r"] as const) {
		const image = imageFor({ projectRoot: "/", ...options }, language);
		const result = await processRunner(runtime, ["image", "inspect", "--format", "{{.Id}}", image], {});
		if (result.exitCode !== 0) continue;
		const id = result.stdout.trim();
		if (!/^sha256:[a-f0-9]{64}$/.test(id))
			throw new Error("Container engine returned an invalid cached image identity");
		images[language] = id;
	}
	return { runtime, images };
}
