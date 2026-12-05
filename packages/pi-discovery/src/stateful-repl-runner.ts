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

const SENTINEL_PREFIX = "__DRONE_REPL_DONE_";
const SENTINEL_TAIL_WINDOW = 256;
const MIN_HARD_STDOUT_BYTES = 1024 * 1024;
const PYTHON_BOOTSTRAP = [
	"def _drone_exec(_b64, _tok):",
	"    import base64, sys, traceback",
	"    _rc = 0",
	"    try:",
	"        _src = base64.b64decode(_b64).decode('utf-8')",
	"        exec(compile(_src, '<cell>', 'exec'), globals())",
	"    except BaseException:",
	"        traceback.print_exc()",
	"        _rc = 1",
	"    sys.stdout.flush()",
	"    sys.stderr.flush()",
	"    _out = sys.__stdout__ or sys.stdout",
	`    _out.write(f"\\n${SENTINEL_PREFIX}{_tok}__:{_rc}\\n")`,
	"    _out.flush()",
	"",
	"",
].join("\n");

const R_BOOTSTRAP = [
	".drone_exec <- function(hex, tok) {",
	"  rc <- 0L",
	"  tryCatch({",
	"    if (nzchar(hex)) {",
	"      idx <- seq.int(1L, nchar(hex), by = 2L)",
	"      bytes <- as.raw(strtoi(substring(hex, idx, idx + 1L), 16L))",
	"      code <- rawToChar(bytes)",
	"      eval(parse(text = code), envir = .GlobalEnv)",
	"    }",
	"  }, error = function(e) {",
	"    cat(paste0('Error: ', conditionMessage(e), '\\n'), file = stderr())",
	"    rc <<- 1L",
	"  })",
	"  flush.console()",
	`  cat(sprintf("\\n${SENTINEL_PREFIX}%s__:%d\\n", tok, rc))`,
	"  flush.console()",
	"}",
	"",
].join("\n");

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

function truncateUtf8Bytes(input: string, maxBytes: number): string {
	const limit = Math.max(0, Math.trunc(maxBytes));
	if (Buffer.byteLength(input, "utf8") <= limit) return input;
	const buf = Buffer.from(input, "utf8").subarray(0, limit);
	return buf.toString("utf8").replace(/\uFFFD$/u, "");
}

interface FrameOutcome {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

function createFrameCollector(
	sentinelRe: RegExp,
	maxOutputBytes: number,
	onMatch: (outcome: FrameOutcome) => void,
	onOverflow: (limit: number) => void,
) {
	const hardLimit = Math.max(maxOutputBytes * 16, MIN_HARD_STDOUT_BYTES);
	const cap = maxOutputBytes + SENTINEL_TAIL_WINDOW;
	let stdoutCaptured = "";
	let stdoutTail = "";
	let stdoutBytes = 0;
	let stderrBuf = "";
	return {
		onStdout(chunk: Buffer) {
			stdoutBytes += chunk.byteLength;
			const text = chunk.toString("utf8");
			if (Buffer.byteLength(stdoutCaptured, "utf8") < cap)
				stdoutCaptured = truncateUtf8Bytes(stdoutCaptured + text, cap);
			stdoutTail = (stdoutTail + text).slice(-(SENTINEL_TAIL_WINDOW * 2));
			const match = sentinelRe.exec(stdoutTail);
			if (match) {
				const capMatch = sentinelRe.exec(stdoutCaptured);
				const rawBefore = (capMatch ? stdoutCaptured.slice(0, capMatch.index) : stdoutCaptured).replaceAll(
					/^\n+|\n+$/gu,
					"",
				);
				const exitCode = Number.parseInt(match[1] ?? "1", 10);
				onMatch({
					stdout: truncateUtf8Bytes(rawBefore, maxOutputBytes),
					stderr: truncateUtf8Bytes(stderrBuf, maxOutputBytes),
					exitCode: Number.isFinite(exitCode) ? exitCode : 1,
				});
				return;
			}
			if (stdoutBytes > hardLimit) onOverflow(hardLimit);
		},
		onStderr(chunk: Buffer) {
			if (Buffer.byteLength(stderrBuf, "utf8") < maxOutputBytes)
				stderrBuf = truncateUtf8Bytes(stderrBuf + chunk.toString("utf8"), maxOutputBytes);
		},
	};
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

function cleanReplStderr(raw: string): string {
	return raw
		.replaceAll(/^(?:>>> |\.\.\. )+/gmu, "")
		.replace(/^Python \d+\.\d+.*?\n/u, "")
		.replace(/^Type "help".*?\n/u, "")
		.trim();
}

function buildCellCommand(language: KernelLanguage, code: string, token: string): string {
	if (language === "python") {
		const encoded = Buffer.from(code, "utf8").toString("base64");
		return `_drone_exec(${JSON.stringify(encoded)}, ${JSON.stringify(token)})\n`;
	}
	const hex = Buffer.from(code, "utf8").toString("hex");
	return `.drone_exec(${JSON.stringify(hex)}, ${JSON.stringify(token)})\n`;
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
			const sentinelRe = new RegExp(`(?:^|\\r?\\n)${SENTINEL_PREFIX}${token}__:(\\d+)\\r?\\n`, "u");
			const command = buildCellCommand(this.language, request.code, token);
			const outcome = await this.executeFramed(proc, command, sentinelRe, request);
			const durationMs = Math.max(0, Date.now() - started);
			const outputs: KernelRunOutput[] = [];
			if (outcome.stdout) {
				outputs.push({
					text: outcome.stdout,
					contentKind: "summary",
					classification: request.dataClassification,
				});
			}
			const stderrText = cleanReplStderr(outcome.stderr);
			if (stderrText) {
				outputs.push({
					text: stderrText,
					contentKind: "raw",
					classification: request.dataClassification,
				});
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
		sentinelRe: RegExp,
		request: KernelRunRequest,
	): Promise<FrameOutcome> {
		const maxOutputBytes = Math.max(1, Math.trunc(request.maxOutputBytes));
		return new Promise((resolveRun, rejectRun) => {
			let settled = false;
			const cleanup = () => {
				clearTimeout(timer);
				proc.stdout.off("data", collector.onStdout);
				proc.stderr.off("data", collector.onStderr);
				proc.off("exit", onExit);
				proc.off("error", onError);
				request.signal?.removeEventListener("abort", onAbort);
			};
			const failAndRecycle = (err: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				if (this.child === proc) this.child = null;
				void this.killProcess(proc).finally(() => rejectRun(err));
			};
			const collector = createFrameCollector(
				sentinelRe,
				maxOutputBytes,
				(outcome) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolveRun(outcome);
				},
				(limit) =>
					failAndRecycle(new Error(`Stateful REPL stdout exceeded hard safety limit (${limit} bytes)`)),
			);
			const onExit = (code: number | null) => {
				if (settled) return;
				settled = true;
				cleanup();
				rejectRun(new Error(`Stateful ${this.language} REPL exited unexpectedly (code ${code ?? "null"})`));
			};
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
