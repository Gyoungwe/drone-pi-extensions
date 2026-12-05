import type { KernelLanguage } from "./domain/kernel-types.js";

export const SENTINEL_PREFIX = "__DRONE_REPL_DONE_";
export const ERR_SENTINEL_PREFIX = "__DRONE_REPL_ERR_";
const SENTINEL_TAIL_WINDOW = 256;
const MIN_HARD_OUTPUT_BYTES = 1024 * 1024;

export const PYTHON_BOOTSTRAP = [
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
	"    _err = sys.__stderr__ or sys.stderr",
	`    _err.write(f"\\n${ERR_SENTINEL_PREFIX}{_tok}__\\n")`,
	"    _err.flush()",
	"",
	"",
].join("\n");

export const R_BOOTSTRAP = [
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
	`  cat(sprintf("\\n${ERR_SENTINEL_PREFIX}%s__\\n", tok), file = stderr())`,
	"  flush.console()",
	"}",
	"",
].join("\n");

export interface FrameOutcome {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export interface FrameSentinels {
	readonly stdoutRe: RegExp;
	readonly stderrRe: RegExp;
}

export function createFrameSentinels(token: string): FrameSentinels {
	return {
		stdoutRe: new RegExp(`(?:^|\\r?\\n)${SENTINEL_PREFIX}${token}__:(\\d+)\\r?\\n`, "u"),
		stderrRe: new RegExp(`(?:^|\\r?\\n)${ERR_SENTINEL_PREFIX}${token}__\\r?\\n`, "u"),
	};
}

export function buildCellCommand(language: KernelLanguage, code: string, token: string): string {
	if (language === "python") {
		const encoded = Buffer.from(code, "utf8").toString("base64");
		return `_drone_exec(${JSON.stringify(encoded)}, ${JSON.stringify(token)})\n`;
	}
	const hex = Buffer.from(code, "utf8").toString("hex");
	return `.drone_exec(${JSON.stringify(hex)}, ${JSON.stringify(token)})\n`;
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
	const limit = Math.max(0, Math.trunc(maxBytes));
	if (Buffer.byteLength(input, "utf8") <= limit) return input;
	const buf = Buffer.from(input, "utf8").subarray(0, limit);
	return buf.toString("utf8").replace(/\uFFFD$/u, "");
}

export function cleanReplStderr(raw: string): string {
	return raw
		.replaceAll(/^(?:>>> |\.\.\. )+/gmu, "")
		.replace(/^Python \d+\.\d+.*?\n/u, "")
		.replace(/^Type "help".*?\n/u, "")
		.trim();
}

interface StreamBuffer {
	captured: string;
	tail: string;
	bytes: number;
	done: boolean;
	text: string;
}

function appendStreamChunk(buf: StreamBuffer, chunk: Buffer, cap: number): void {
	buf.bytes += chunk.byteLength;
	const text = chunk.toString("utf8");
	if (Buffer.byteLength(buf.captured, "utf8") < cap) {
		buf.captured = truncateUtf8Bytes(buf.captured + text, cap);
	}
	buf.tail = (buf.tail + text).slice(-(SENTINEL_TAIL_WINDOW * 2));
}

function extractFrameText(captured: string, sentinelRe: RegExp, maxOutputBytes: number): string {
	const capMatch = sentinelRe.exec(captured);
	const rawBefore = (capMatch ? captured.slice(0, capMatch.index) : captured).replaceAll(/^\n+|\n+$/gu, "");
	return truncateUtf8Bytes(rawBefore, maxOutputBytes);
}

/**
 * Dual-pipe (FD 1 + FD 2) frame collector.
 * Resolves only after BOTH stdout and stderr sentinels arrive, preventing
 * kernel-buffered stderr bytes from leaking across cell boundaries.
 */
export function createFrameCollector(
	sentinels: FrameSentinels,
	maxOutputBytes: number,
	onMatch: (outcome: FrameOutcome) => void,
	onOverflow: (limit: number) => void,
) {
	const hardLimit = Math.max(maxOutputBytes * 16, MIN_HARD_OUTPUT_BYTES);
	const cap = maxOutputBytes + SENTINEL_TAIL_WINDOW;
	const stdoutBuf: StreamBuffer = { captured: "", tail: "", bytes: 0, done: false, text: "" };
	const stderrBuf: StreamBuffer = { captured: "", tail: "", bytes: 0, done: false, text: "" };
	let exitCode = 1;
	let emitted = false;

	const tryEmit = () => {
		if (emitted || !stdoutBuf.done || !stderrBuf.done) return;
		emitted = true;
		onMatch({ stdout: stdoutBuf.text, stderr: stderrBuf.text, exitCode });
	};

	return {
		onStdout(chunk: Buffer) {
			if (emitted || stdoutBuf.done) return;
			appendStreamChunk(stdoutBuf, chunk, cap);
			const match = sentinels.stdoutRe.exec(stdoutBuf.tail);
			if (match) {
				const parsed = Number.parseInt(match[1] ?? "1", 10);
				exitCode = Number.isFinite(parsed) ? parsed : 1;
				stdoutBuf.text = extractFrameText(stdoutBuf.captured, sentinels.stdoutRe, maxOutputBytes);
				stdoutBuf.done = true;
				tryEmit();
				return;
			}
			if (stdoutBuf.bytes > hardLimit) onOverflow(hardLimit);
		},
		onStderr(chunk: Buffer) {
			if (emitted || stderrBuf.done) return;
			appendStreamChunk(stderrBuf, chunk, cap);
			if (sentinels.stderrRe.test(stderrBuf.tail)) {
				stderrBuf.text = extractFrameText(stderrBuf.captured, sentinels.stderrRe, maxOutputBytes);
				stderrBuf.done = true;
				tryEmit();
				return;
			}
			if (stderrBuf.bytes > hardLimit) onOverflow(hardLimit);
		},
	};
}
