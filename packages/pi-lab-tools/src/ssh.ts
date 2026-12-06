import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "@gyoungwe/node-runtime/schema";
import { DATA_COMPUTE_NAMESPACE, type SshHostEntry } from "./contracts.js";
import {
	approveRemoteCommand,
	type RemoteConfirmFn,
	type RemoteContextLike,
	type RemotePolicyFn,
} from "./remote-policy.js";
import { recordSshActivity } from "./ssh-activity.js";
import { type EventBusLike, resolveRegisteredHost, resolveSshHosts } from "./ssh-hosts.js";
import { sanitizeCommandPreview } from "./ssh-probe-parse.js";

export interface SshRunnerOptions {
	signal?: AbortSignal;
	timeoutMs: number;
}

export interface SshRunnerResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	timedOut: boolean;
	truncated: boolean;
}

export type SshRunner = (args: string[], options: SshRunnerOptions) => Promise<SshRunnerResult>;

export interface SshToolOptions {
	events?: EventBusLike;
	confirm?: RemoteConfirmFn;
	policy?: RemotePolicyFn;
	run?: SshRunner;
	hosts?: () => Promise<SshHostEntry[]>;
	agentDir?: string;
	home?: string;
}

export const MAX_SSH_OUTPUT_BYTES = 128 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

const sshParams = Type.Object({
	host: Type.String({
		minLength: 1,
		maxLength: 255,
		description: "SSH host or configured host alias (do not include a command or options)",
	}),
	username: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 128,
			description: "Remote username; omit to use the local SSH configuration",
		}),
	),
	port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "SSH port (default 22)" })),
	command: Type.String({
		minLength: 1,
		maxLength: 32_000,
		description: "Command to execute remotely; passed as one argument to ssh",
	}),
	workdir: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 2048,
			description: "Optional remote working directory (runs `cd <workdir> && <command>`)",
		}),
	),
	keyPath: Type.Optional(
		Type.String({
			maxLength: 4096,
			description: "Optional local private key path; only files under ~/.ssh are accepted",
		}),
	),
	timeoutSeconds: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 120, description: "Timeout in seconds (1-120, default 30)" }),
	),
	timeout: Type.Optional(
		Type.Integer({ minimum: 1_000, maximum: MAX_TIMEOUT_MS, description: "Timeout in milliseconds" }),
	),
});

export type SshToolParams = Static<typeof sshParams>;

export interface SshToolDetails {
	v: 1;
	destination: string;
	command: string;
	workdir?: string;
	keyPath?: string;
	exitCode: number | null;
	timedOut: boolean;
	truncated: boolean;
}

function expandHome(rawPath: string, home = homedir()): string {
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(home, rawPath.slice(2));
	return rawPath;
}

function canonicalizePath(targetPath: string): string {
	const resolved = resolve(targetPath);
	const suffix: string[] = [];
	let current = resolved;
	for (;;) {
		try {
			const real = realpathSync(current);
			return suffix.length > 0 ? resolve(real, ...suffix.reverse()) : real;
		} catch {
			const parent = dirname(current);
			if (parent === current) return resolved;
			suffix.push(relative(parent, current));
			current = parent;
		}
	}
}

/** Resolve and constrain an identity path to the user's .ssh directory (including symlinks). */
export function resolveSshKeyPath(rawPath: string, home = homedir()): string {
	if (rawPath.includes("\0")) throw new Error("ssh: keyPath contains an invalid null byte");
	const absolute = resolve(expandHome(rawPath, home));
	const sshRoot = resolve(home, ".ssh");
	const rel = relative(sshRoot, absolute);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error("ssh: keyPath must point to a file under ~/.ssh");
	}
	const realRoot = canonicalizePath(sshRoot);
	const realTarget = canonicalizePath(absolute);
	const realRel = relative(realRoot, realTarget);
	if (realRel === "" || realRel.startsWith("..") || isAbsolute(realRel)) {
		throw new Error("ssh: keyPath must point to a file under ~/.ssh");
	}
	return realTarget;
}

function validateHost(host: string): void {
	if (!/^[A-Za-z0-9._:%\-[\]]+$/u.test(host) || host.startsWith("-")) {
		throw new Error("ssh: invalid host (use a host name, alias, IPv4, or IPv6 literal)");
	}
}

function validateUsername(username: string | undefined): void {
	if (username !== undefined && (username.startsWith("-") || !/^[A-Za-z0-9._-]+$/u.test(username))) {
		throw new Error("ssh: invalid username");
	}
}

function validatePort(port: number | undefined): void {
	if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
		throw new Error("ssh: invalid port");
	}
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Build argv without a shell; command is intentionally one trailing argument. */
export function buildSshArgs(
	params: SshToolParams,
	home = homedir(),
): { args: string[]; remoteCommand: string; keyPath?: string } {
	validateHost(params.host);
	validateUsername(params.username);
	validatePort(params.port);
	if (!params.command.trim()) throw new Error("ssh: command must not be empty");
	if (params.command.includes("\0")) throw new Error("ssh: command contains an invalid null byte");
	if (params.workdir !== undefined) {
		if (!params.workdir.trim() || params.workdir.includes("\0")) {
			throw new Error("ssh: invalid workdir");
		}
	}
	const keyPath = params.keyPath ? resolveSshKeyPath(params.keyPath, home) : undefined;
	const destination = params.username ? `${params.username}@${params.host}` : params.host;
	const remoteCommand = params.workdir
		? `cd ${shellQuote(params.workdir)} && ${params.command}`
		: params.command;
	const args = [
		"-n",
		"-o",
		"BatchMode=yes",
		"-o",
		"RequestTTY=no",
		"-o",
		"ConnectTimeout=15",
		"-p",
		String(params.port ?? 22),
	];
	if (keyPath) args.push("-i", keyPath, "-o", "IdentitiesOnly=yes");
	args.push("--", destination, remoteCommand);
	return { args, remoteCommand, ...(keyPath ? { keyPath } : {}) };
}

function appendOutput(chunks: Buffer[], state: { bytes: number; truncated: boolean }, chunk: Buffer): void {
	if (state.bytes >= MAX_SSH_OUTPUT_BYTES) {
		state.truncated = true;
		return;
	}
	const room = MAX_SSH_OUTPUT_BYTES - state.bytes;
	if (chunk.byteLength > room) {
		chunks.push(chunk.subarray(0, room));
		state.bytes = MAX_SSH_OUTPUT_BYTES;
		state.truncated = true;
		return;
	}
	chunks.push(chunk);
	state.bytes += chunk.byteLength;
}

/** Execute OpenSSH with no shell, no stdin, bounded output (128 KiB), timeout, and cancellation. */
export function runLocalSsh(args: string[], options: SshRunnerOptions): Promise<SshRunnerResult> {
	return new Promise((resolveResult, reject) => {
		const child = spawn("ssh", args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const stdoutState = { bytes: 0, truncated: false };
		const stderrState = { bytes: 0, truncated: false };
		let timedOut = false;
		let settled = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, options.timeoutMs);
		const abort = () => child.kill();
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => appendOutput(stdout, stdoutState, chunk));
		child.stderr?.on("data", (chunk: Buffer) => appendOutput(stderr, stderrState, chunk));
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
			reject(error);
		});
		child.once("close", (exitCode) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
			resolveResult({
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
				exitCode,
				timedOut,
				truncated: stdoutState.truncated || stderrState.truncated,
			});
		});
	});
}

function truncateText(value: string, maxBytes = MAX_SSH_OUTPUT_BYTES): { text: string; truncated: boolean } {
	const buf = Buffer.from(value, "utf8");
	if (buf.byteLength <= maxBytes) return { text: value, truncated: false };
	return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function formatOutput(result: SshRunnerResult): { text: string; truncated: boolean } {
	const out = truncateText(result.stdout);
	const err = truncateText(result.stderr);
	const truncated = result.truncated || out.truncated || err.truncated;
	const chunks = [`ssh exit code: ${result.exitCode ?? "unknown"}`];
	if (result.timedOut) chunks.push("ssh timed out");
	if (out.text) chunks.push(`stdout:\n${out.text}`);
	if (err.text) chunks.push(`stderr:\n${err.text}`);
	if (truncated) chunks.push("[ssh output truncated at 128 KiB]");
	return { text: chunks.join("\n"), truncated };
}

async function executeSshTool(
	options: SshToolOptions,
	rawParams: SshToolParams,
	signal: AbortSignal | undefined,
	ctx: unknown,
): Promise<AgentToolResult<SshToolDetails>> {
	if (signal?.aborted) throw new Error("ssh: operation aborted");
	const hostList = options.hosts
		? await options.hosts()
		: await resolveSshHosts(options.events, { agentDir: options.agentDir, home: options.home });
	const params: SshToolParams = { ...rawParams, host: resolveRegisteredHost(rawParams.host, hostList) };
	const { args, remoteCommand, keyPath } = buildSshArgs(params, options.home);
	const destination = params.username ? `${params.username}@${params.host}` : params.host;
	await approveRemoteCommand({
		tool: "ssh",
		host: destination,
		command: remoteCommand,
		ctx: ctx as RemoteContextLike | undefined,
		events: options.events,
		policy: options.policy,
		confirm: options.confirm,
		details: [
			"The agent wants to run one command on a remote host using OpenSSH.",
			`Host: ${destination}:${params.port ?? 22}`,
			`Command: ${remoteCommand}`,
			`Identity: ${keyPath ?? "OpenSSH default identity / agent"}`,
		],
	});
	const timeoutMs =
		params.timeoutSeconds !== undefined
			? Math.min(params.timeoutSeconds * 1000, MAX_TIMEOUT_MS)
			: (params.timeout ?? DEFAULT_TIMEOUT_MS);
	const runner = options.run ?? runLocalSsh;
	const result = await runner(args, { signal, timeoutMs });
	const status =
		result.exitCode === 255 || result.timedOut
			? "unreachable"
			: result.exitCode === null
				? "error"
				: "healthy";
	recordSshActivity(
		{
			v: 1,
			alias: rawParams.host,
			host: params.host,
			port: params.port ?? 22,
			...(params.username ? { username: params.username } : {}),
			kind: "exec",
			status,
			commandPreview: sanitizeCommandPreview(remoteCommand),
			...(params.workdir ? { workdir: params.workdir } : {}),
			exitCode: result.exitCode,
			timedOut: result.timedOut,
			observedAt: new Date().toISOString(),
		},
		{ events: options.events, agentDir: options.agentDir, home: options.home },
	);
	const formatted = formatOutput(result);
	return {
		content: [{ type: "text", text: formatted.text }],
		details: {
			v: 1,
			destination,
			command: remoteCommand,
			...(params.workdir ? { workdir: params.workdir } : {}),
			...(keyPath ? { keyPath } : {}),
			exitCode: result.exitCode,
			timedOut: result.timedOut,
			truncated: formatted.truncated,
		},
	};
}

export function makeSshTool(options: SshToolOptions = {}): ToolDefinition<typeof sshParams, SshToolDetails> {
	return {
		name: "ssh",
		label: "SSH",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
		description:
			"Run one remote command over OpenSSH using the local SSH agent or an identity under ~/.ssh. Fail-closed: every command is evaluated by host policy or user confirmation before connecting. No shell, no stdin, no password prompt; output is capped at 128 KiB.",
		promptSnippet: "ssh({host, command, username?, workdir?, timeoutSeconds?})",
		promptGuidelines: [
			"SSH commands require host policy approval or user confirmation before connecting.",
			"Never include private key contents in a prompt or command; pass only a ~/.ssh key path when needed.",
			"Call ssh_hosts to list configured host aliases or display names.",
		],
		parameters: sshParams,
		execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
			executeSshTool(options, rawParams, signal, ctx),
	};
}
