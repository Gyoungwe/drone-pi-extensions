import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type {
	ControlledKernelRunner,
	KernelLanguage,
	KernelRunnerCapabilities,
	KernelRunOutput,
	KernelRunRequest,
	KernelRunResult,
} from "./domain/kernel-types.js";

const SENTINEL_PREFIX = "__DRONE_REPL_DONE_";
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
	`    sys.stdout.write(f"\\n${SENTINEL_PREFIX}{_tok}__:{_rc}\\n")`,
	"    sys.stdout.flush()",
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
	private readonly language: KernelLanguage;
	private readonly command: string;
	private readonly args: readonly string[];
	private child: ChildProcessWithoutNullStreams | null = null;
	private closed = false;
	private busy = false;

	constructor(options: StatefulReplRunnerOptions) {
		this.language = options.language;
		this.lockedRunDirectory = resolveLockedRunDirectory(options.projectRoot, options.runDirectory);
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
		return this.child !== null && this.child.exitCode === null && !this.child.killed;
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
		if (this.closed) throw new Error("Stateful REPL runner is closed");
		if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
		await mkdir(this.lockedRunDirectory, { recursive: true });
		const proc = spawn(this.command, [...this.args], {
			cwd: this.lockedRunDirectory,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				PYTHONUNBUFFERED: "1",
				PYTHONDONTWRITEBYTECODE: "1",
			},
		});
		this.child = proc;
		proc.once("exit", () => {
			if (this.child === proc) this.child = null;
		});
		proc.stdin.write(this.language === "python" ? PYTHON_BOOTSTRAP : R_BOOTSTRAP);
		return proc;
	}

	private async killProcess(proc: ChildProcessWithoutNullStreams): Promise<void> {
		if (proc.exitCode !== null) return;
		await new Promise<void>((resolveExit) => {
			const forceTimer = setTimeout(() => {
				if (proc.exitCode === null) proc.kill("SIGKILL");
			}, 400);
			proc.once("exit", () => {
				clearTimeout(forceTimer);
				resolveExit();
			});
			try {
				proc.stdin.end();
			} catch {
				// Ignore broken pipe during shutdown.
			}
			proc.kill("SIGTERM");
		});
	}

	async run(request: KernelRunRequest): Promise<KernelRunResult> {
		if (request.language !== this.language) {
			throw new Error(`StatefulReplRunner is configured for ${this.language}, got ${request.language}`);
		}
		if (this.busy) throw new Error("Stateful REPL runner is busy executing another cell");
		resolveLockedRunDirectory(resolve(this.lockedRunDirectory, "..", ".."), request.runDirectory);
		this.busy = true;
		const started = Date.now();
		try {
			const proc = await this.ensureProcess();
			const token = randomBytes(8).toString("hex");
			const sentinelRe = new RegExp(`${SENTINEL_PREFIX}${token}__:(\\d+)\\r?\\n`, "u");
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
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		return new Promise((resolveRun, rejectRun) => {
			let stdoutBuf = "";
			let stderrBuf = "";
			let settled = false;

			const cleanup = () => {
				clearTimeout(timer);
				proc.stdout.off("data", onStdout);
				proc.stderr.off("data", onStderr);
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

			const onStdout = (chunk: Buffer) => {
				stdoutBuf += chunk.toString("utf8");
				const match = sentinelRe.exec(stdoutBuf);
				if (!match) return;
				settled = true;
				cleanup();
				const before = stdoutBuf.slice(0, match.index).replaceAll(/^\n+|\n+$/gu, "");
				const exitCode = Number.parseInt(match[1] ?? "1", 10);
				resolveRun({
					stdout: before.slice(0, request.maxOutputBytes),
					stderr: stderrBuf.slice(0, request.maxOutputBytes),
					exitCode: Number.isFinite(exitCode) ? exitCode : 1,
				});
			};

			const onStderr = (chunk: Buffer) => {
				if (stderrBuf.length < request.maxOutputBytes) {
					stderrBuf += chunk.toString("utf8");
				}
			};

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
			proc.stdout.on("data", onStdout);
			proc.stderr.on("data", onStderr);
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
