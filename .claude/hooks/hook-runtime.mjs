import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

export function hookEnv() {
	const localBin = join(homedir(), ".local", "bin");
	const curPath = process.env.PATH ?? "";
	return {
		...process.env,
		DISABLE_TELEMETRY: "1",
		PATH: curPath.includes(localBin) ? curPath : `${localBin}:${curPath}`,
	};
}

export function stateRoot() {
	return process.env.DRONE_MWG_STATE_DIR || join(homedir(), ".cache", "drone-modern-web-guidance");
}

export function readJsonSafe(filePath) {
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

export function writeJsonSafe(filePath, data) {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

function splitNull(buf) {
	return buf.toString("utf8").split("\0").filter(Boolean);
}

export function listChangedRepoFiles(root) {
	const files = new Set();
	const gitOpts = { cwd: root, stdio: ["ignore", "pipe", "ignore"] };
	try {
		for (const f of splitNull(execFileSync("git", ["diff", "--name-only", "-z", "HEAD"], gitOpts))) {
			files.add(f);
		}
	} catch {
		// Ignore when HEAD is unborn or not a git repo.
	}
	try {
		for (const f of splitNull(
			execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], gitOpts),
		)) {
			files.add(f);
		}
	} catch {
		// Ignore outside git repos.
	}
	try {
		execFileSync("git", ["rev-parse", "--verify", "origin/main"], gitOpts);
		const head = execFileSync("git", ["rev-parse", "HEAD"], { ...gitOpts, encoding: "utf8" }).trim();
		const base = execFileSync("git", ["merge-base", "origin/main", "HEAD"], {
			...gitOpts,
			encoding: "utf8",
		}).trim();
		if (head && base && head !== base) {
			for (const f of splitNull(
				execFileSync("git", ["diff", "--name-only", "-z", "origin/main...HEAD"], gitOpts),
			)) {
				files.add(f);
			}
		}
	} catch {
		// origin/main ref may not exist in standalone repos.
	}
	return [...files].filter((f) => existsSync(join(root, f)));
}

export function canonicalizeNearest(target) {
	const resolved = resolve(target);
	try {
		return realpathSync(resolved);
	} catch {
		const parent = dirname(resolved);
		return parent === resolved ? resolved : join(canonicalizeNearest(parent), basename(resolved));
	}
}

export function resolveWorktreeContext(startCwd, fallbackRoot) {
	const base = canonicalizeNearest(startCwd || process.env.CLAUDE_PROJECT_DIR || fallbackRoot);
	const gitOpts = { cwd: base, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
	try {
		const root = canonicalizeNearest(execFileSync("git", ["rev-parse", "--show-toplevel"], gitOpts).trim());
		const rootOpts = { ...gitOpts, cwd: root };
		const headSha = execFileSync("git", ["rev-parse", "HEAD"], rootOpts).trim();
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], rootOpts).trim();
		return { root, headSha, branch };
	} catch {
		return { root: base, headSha: "unknown", branch: "" };
	}
}

export function extractToolPath(payload) {
	const args = payload.toolCall?.args ?? {};
	const input = payload.tool_input ?? {};
	return args.Path ?? args.TargetFile ?? args.AbsolutePath ?? input.file_path ?? input.path ?? "";
}

export function emitDecision(engine, event, outcome) {
	if (engine === "claude") {
		if (outcome.block) console.error(outcome.reason);
		else if (event === "SessionStart" && outcome.notice) console.log(outcome.notice);
		process.exit(outcome.block ? 2 : 0);
	}
	const agyMap = {
		SessionStart: outcome.notice
			? { injectSteps: [{ systemMessage: { systemMessage: outcome.notice } }] }
			: {},
		PreToolUse: outcome.block ? { decision: "deny", reason: outcome.reason } : { decision: "allow" },
		Stop: outcome.block ? { decision: "continue", reason: outcome.reason } : { decision: "" },
	};
	process.stdout.write(`${JSON.stringify(agyMap[event] ?? {})}\n`);
}

function readStdinPayload() {
	if (process.stdin.isTTY) return {};
	try {
		const raw = readFileSync(0, "utf8").trim();
		const parsed = raw ? JSON.parse(raw) : {};
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

export function dispatchHookMain(extraOptions, runCli, handleHook) {
	const { values } = parseArgs({
		strict: false,
		options: {
			"auto-update": { type: "boolean" },
			force: { type: "boolean" },
			status: { type: "boolean" },
			cwd: { type: "string" },
			engine: { type: "string" },
			event: { type: "string" },
			...extraOptions,
		},
	});
	if (runCli(values)) return;
	const payload = readStdinPayload();
	const engine =
		typeof values.engine === "string" ? values.engine : payload.hook_event_name ? "claude" : "agy";
	const event =
		typeof values.event === "string"
			? values.event
			: (payload.hookEventName ?? payload.hook_event_name ?? "");
	handleHook(engine, event, payload);
}
