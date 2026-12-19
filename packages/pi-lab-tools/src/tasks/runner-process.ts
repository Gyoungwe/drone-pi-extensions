import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalizePathSync } from "@gyoungwe/node-runtime/path-safety";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";
import {
	type EventBusLike,
	LAB_TOOLS_TASK_REMOTE_TOPIC,
	type TaskRemoteStartHandle,
	type TaskRemoteStartRequest,
} from "../contracts.js";
import {
	approveRemoteCommand,
	type RemoteConfirmFn,
	type RemoteContextLike,
	type RemotePolicyFn,
} from "../remote-policy.js";
import { resolveSshHosts } from "../ssh-hosts.js";
import { type PersistedTaskRecord, sanitizeTaskTitle } from "./store-readonly.js";

export interface TaskRunnerOptions {
	events?: EventBusLike;
	agentDir?: string;
	home?: string;
	confirm?: RemoteConfirmFn;
	policy?: RemotePolicyFn;
	ctx?: RemoteContextLike;
}

const MAX_SAFE_PID = 0x7fff_ffff;

function isSafeTargetPid(pid: number): boolean {
	return Number.isSafeInteger(pid) && pid > 1 && pid <= MAX_SAFE_PID && pid !== process.pid;
}

export function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
	if (!isSafeTargetPid(pid)) return;
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
		}
	}
	try {
		process.kill(pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

export function parseLinuxProcStat(raw: string): { state: string; pgid: number } | undefined {
	const right = raw.lastIndexOf(")");
	if (right < 0) return undefined;
	const after = raw
		.slice(right + 1)
		.trim()
		.split(/\s+/);
	const pgid = Number(after[2]);
	return after[0] && Number.isFinite(pgid) ? { state: after[0], pgid } : undefined;
}

function hasNonZombieInLinuxPgrp(pgid: number): boolean {
	try {
		for (const name of readdirSync("/proc")) {
			if (!/^[0-9]+$/.test(name)) continue;
			try {
				const raw = readFileSync(`/proc/${name}/stat`, "utf8");
				const right = raw.lastIndexOf(")");
				if (right < 0) continue;
				const after = raw
					.slice(right + 1)
					.trim()
					.split(/\s+/);
				const state = after[0];
				const memberPgid = Number(after[2]);
				if (memberPgid === pgid && state !== "Z" && state !== "X") return true;
			} catch {
				// Process exited concurrently while scanning /proc.
			}
		}
		return false;
	} catch {
		return true;
	}
}

export function isProcessGroupAlive(pid: number): boolean {
	if (!isSafeTargetPid(pid)) return false;
	try {
		process.kill(process.platform !== "win32" ? -pid : pid, 0);
	} catch {
		return false;
	}
	if (process.platform === "linux") {
		return hasNonZombieInLinuxPgrp(pid);
	}
	return true;
}

export function validateTaskWorkdir(cwd: string, home: string): string {
	const resolved = resolve(cwd);
	const canonical = canonicalizePathSync(resolved);
	const canonicalHome = canonicalizePathSync(home);
	if (isSensitivePath(canonical, canonicalHome)) {
		throw new Error("task_start: refusing to run a background task inside a sensitive directory.");
	}
	return resolved;
}

export async function tryRemoteConnector(
	events: EventBusLike | undefined,
	record: PersistedTaskRecord,
	command: string,
	timeoutSeconds?: number,
): Promise<TaskRemoteStartHandle | undefined> {
	if (!events) return undefined;
	let claimed = false;
	let replyPromise: Promise<TaskRemoteStartHandle> | undefined;
	let resolveReply: ((handle: TaskRemoteStartHandle | Promise<TaskRemoteStartHandle>) => void) | undefined;
	const request: TaskRemoteStartRequest = {
		v: 1,
		taskId: record.taskId,
		title: record.title,
		host: record.host,
		command,
		cwd: record.cwd,
		...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
		claim: () => {
			if (claimed) return;
			claimed = true;
			replyPromise = new Promise<TaskRemoteStartHandle>((resolveHandle) => {
				resolveReply = (value) => resolveHandle(Promise.resolve(value));
			});
		},
		reply: (handle) => {
			if (!claimed) {
				claimed = true;
				replyPromise = Promise.resolve(handle);
				return;
			}
			resolveReply?.(handle);
		},
	};
	events.emit(LAB_TOOLS_TASK_REMOTE_TOPIC, request);
	if (!claimed || !replyPromise) return undefined;
	return replyPromise;
}

export async function buildRemoteSshSpawn(
	host: string,
	command: string,
	options: TaskRunnerOptions,
): Promise<{ bin: string; args: string[] }> {
	const hosts = await resolveSshHosts(options.events, {
		agentDir: options.agentDir,
		home: options.home,
	});
	const matched = hosts.find((entry) => entry.alias === host || entry.endpoint === host);
	if (!matched) {
		throw new Error(`task_start: remote host "${host}" is not registered in ssh_hosts.`);
	}
	await approveRemoteCommand({
		tool: "ssh",
		host: matched.alias,
		command,
		details: [`host: ${matched.alias}`, `command: ${sanitizeTaskTitle(command, 200, options.home)}`],
		ctx: options.ctx,
		events: options.events,
		confirm: options.confirm,
		policy: options.policy,
	});
	const targetHost = matched.endpoint ?? matched.alias;
	const destination = matched.user ? `${matched.user}@${targetHost}` : targetHost;
	const args = ["-o", "BatchMode=yes"];
	if (matched.port && matched.port !== 22) args.push("-p", String(matched.port));
	args.push("--", destination, command);
	return { bin: "ssh", args };
}
