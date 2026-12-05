import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	ControlledKernelRunner,
	KernelLanguage,
	KernelRunnerCapabilities,
	KernelRunOutput,
	KernelRunRequest,
	KernelRunResult,
} from "./domain/kernel-types.js";
import {
	buildCellCommand,
	cleanReplStderr,
	createFrameCollector,
	createFrameSentinels,
	type FrameOutcome,
	type FrameSentinels,
	PYTHON_BOOTSTRAP,
	R_BOOTSTRAP,
} from "./stateful-repl-protocol.js";

export interface StatefulReplRunnerOptions {
	readonly projectRoot: string;
	readonly runDirectory: string;
	readonly language: KernelLanguage;
	readonly pythonCommand?: string;
	readonly rCommand?: string;
	readonly capabilityKind?: "container" | "fixture";
}

/** Validate that `runDirectory` resolves strictly inside `<projectRoot>/runs/`. */
export function resolveLockedRunDirectory(projectRoot: string, runDirectory: string): string {
	const runsRoot = resolve(projectRoot, "runs");
	const target = isAbsolute(runDirectory) ? resolve(runDirectory) : resolve(projectRoot, runDirectory);
	const rel = relative(runsRoot, target);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Run directory must stay inside ${runsRoot}`);
	}
	return target;
}

async function assertNoSymlinkDir(segment: string, expectedBase: string): Promise<void> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(segment);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (info.isSymbolicLink()) throw new Error(`Refusing to follow symlink in run directory: ${segment}`);
	if (!info.isDirectory()) throw new Error(`Run directory path segment must be a directory: ${segment}`);
	const real = await realpath(segment);
	const rel = relative(expectedBase, real);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Run directory escapes project runs root via symlink: ${segment}`);
	}
}

/** Verify `runDirectory` stays inside `<projectRoot>/runs/` with zero symlink traversal. */
export async function assertLockedRunDirectorySafe(
	projectRoot: string,
	runDirectory: string,
): Promise<string> {
	const target = resolveLockedRunDirectory(projectRoot, runDirectory);
	const canonicalProject = await realpath(resolve(projectRoot));
	const runsRoot = resolve(projectRoot, "runs");
	await assertNoSymlinkDir(runsRoot, canonicalProject);
	const canonicalRuns = await realpath(runsRoot).catch(() => join(canonicalProject, "runs"));
	const parts = relative(runsRoot, target).split(sep).filter(Boolean);
	let cursor = runsRoot;
	for (const part of parts) {
		cursor = join(cursor, part);
		await assertNoSymlinkDir(cursor, canonicalRuns);
	}
	return target;
}

function signalProcessGroup(proc: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
	if (process.platform !== "win32" && typeof proc.pid === "number") {
		try {
			process.kill(-proc.pid, signal);
			return;
		} catch {
			// Fall back to direct child signal if process group already exited.
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// Ignore ESRCH on already exited process.
	}
}

/**
 * Controlled local persistent Python / R subprocess kernel implementing `ControlledKernelRunner`.
 * Keeps variables (e.g. loaded `.h5ad` / `.rds` matrices) resident in memory across cells,
 * locked to `<projectRoot>/runs/<runDir>`, with timeout interruption and clean process reaping.
 */
export class StatefulReplRunner implements ControlledKernelRunner {
	readonly capabilities: KernelRunnerCapabilities;
	readonly lockedRunDirectory: string;
	private readonly projectRoot: string;
	private readonly language: KernelLanguage;
	private readonly command: string;
	private readonly args: readonly string[];
	private child: ChildProcessWithoutNullStreams | null = null;
	private closed = false;
	private busy = false;

	constructor(options: StatefulReplRunnerOptions) {
		this.language = options.language;
		this.projectRoot = resolve(options.projectRoot);
		this.lockedRunDirectory = resolveLockedRunDirectory(this.projectRoot, options.runDirectory);
		this.command =
			options.language === "python" ? (options.pythonCommand ?? "python3") : (options.rCommand ?? "R");
		this.args = options.language === "python" ? ["-u", "-i"] : ["--vanilla", "--slave", "-q"];
		this.capabilities = {
			kind: options.capabilityKind ?? "container",
			languages: [options.language],
			networkDisabled: true,
			writesOnlyToRunDirectory: true,
		};
	}

	get isAlive(): boolean {
		return (
			this.child !== null &&
			this.child.exitCode === null &&
			this.child.signalCode === null &&
			!this.child.killed
		);
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
		if (this.closed) throw new Error("Stateful REPL runner is closed");
		if (this.isAlive && this.child) return this.child;
		await assertLockedRunDirectorySafe(this.projectRoot, this.lockedRunDirectory);
		await mkdir(this.lockedRunDirectory, { recursive: true });
		await assertLockedRunDirectorySafe(this.projectRoot, this.lockedRunDirectory);
		const proc = spawn(this.command, [...this.args], {
			cwd: this.lockedRunDirectory,
			shell: false,
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				PYTHONUNBUFFERED: "1",
				PYTHONDONTWRITEBYTECODE: "1",
			},
		});
		proc.stdin.on("error", () => undefined);
		this.child = proc;
		proc.once("exit", () => {
			if (this.child === proc) this.child = null;
		});
		proc.stdin.write(this.language === "python" ? PYTHON_BOOTSTRAP : R_BOOTSTRAP);
		return proc;
	}

	private async killProcess(proc: ChildProcessWithoutNullStreams): Promise<void> {
		if (proc.exitCode !== null || proc.signalCode !== null) return;
		await new Promise<void>((resolveExit) => {
			const forceTimer = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) signalProcessGroup(proc, "SIGKILL");
			}, 400);
			forceTimer.unref?.();
			proc.once("exit", () => {
				clearTimeout(forceTimer);
				resolveExit();
			});
			try {
				proc.stdin.end();
			} catch {
				// Ignore broken pipe during shutdown.
			}
			signalProcessGroup(proc, "SIGTERM");
		});
	}

	async run(request: KernelRunRequest): Promise<KernelRunResult> {
		if (request.language !== this.language) {
			throw new Error(`StatefulReplRunner is configured for ${this.language}, got ${request.language}`);
		}
		if (this.busy) throw new Error("Stateful REPL runner is busy executing another cell");
		const requestedDir = resolveLockedRunDirectory(this.projectRoot, request.runDirectory);
		if (requestedDir !== this.lockedRunDirectory) {
			throw new Error(`Run directory ${requestedDir} does not match locked runner directory`);
		}
		this.busy = true;
		const started = Date.now();
		try {
			const proc = await this.ensureProcess();
			const token = randomBytes(16).toString("hex");
			const sentinels = createFrameSentinels(token);
			const command = buildCellCommand(this.language, request.code, token);
			const outcome = await this.executeFramed(proc, command, sentinels, request);
			const durationMs = Math.max(0, Date.now() - started);
			const outputs: KernelRunOutput[] = [];
			for (const text of [outcome.stdout, cleanReplStderr(outcome.stderr)]) {
				if (text) outputs.push({ text, contentKind: "summary", classification: request.dataClassification });
			}
			const producedBytes = outputs.reduce((acc, item) => acc + Buffer.byteLength(item.text, "utf8"), 0);
			return { exitCode: outcome.exitCode, outputs, durationMs, producedBytes };
		} finally {
			this.busy = false;
		}
	}

	private executeFramed(
		proc: ChildProcessWithoutNullStreams,
		command: string,
		sentinels: FrameSentinels,
		request: KernelRunRequest,
	): Promise<FrameOutcome> {
		const maxOutputBytes = Math.max(1, Math.trunc(request.maxOutputBytes));
		return new Promise((resolveRun, rejectRun) => {
			let settled = false;
			const settle = (action: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				proc.stdout.off("data", collector.onStdout);
				proc.stderr.off("data", collector.onStderr);
				proc.off("exit", onExit);
				proc.off("error", onError);
				request.signal?.removeEventListener("abort", onAbort);
				action();
			};
			const failAndRecycle = (err: Error) =>
				settle(() => {
					if (this.child === proc) this.child = null;
					void this.killProcess(proc).finally(() => rejectRun(err));
				});
			const collector = createFrameCollector(
				sentinels,
				maxOutputBytes,
				(outcome) => settle(() => resolveRun(outcome)),
				(limit) =>
					failAndRecycle(new Error(`Stateful REPL output exceeded hard safety limit (${limit} bytes)`)),
			);
			const onExit = (code: number | null) =>
				settle(() =>
					rejectRun(new Error(`Stateful ${this.language} REPL exited unexpectedly (code ${code ?? "null"})`)),
				);
			const onError = (err: Error) => failAndRecycle(err);
			const onAbort = () => failAndRecycle(new Error("Stateful REPL execution aborted"));
			const timer = setTimeout(
				() => failAndRecycle(new Error(`Stateful REPL execution timed out after ${request.timeoutMs}ms`)),
				request.timeoutMs,
			);
			if (request.signal?.aborted) {
				onAbort();
				return;
			}
			request.signal?.addEventListener("abort", onAbort, { once: true });
			proc.stdout.on("data", collector.onStdout);
			proc.stderr.on("data", collector.onStderr);
			proc.once("exit", onExit);
			proc.once("error", onError);
			proc.stdin.write(command);
		});
	}

	async close(): Promise<void> {
		this.closed = true;
		const proc = this.child;
		this.child = null;
		if (proc) await this.killProcess(proc);
	}
}
