import {
	type EventBusLike,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
	type RemoteCommandVerdict,
	type RemotePolicyRequest,
} from "./contracts.js";

export interface RemoteContextLike {
	cwd?: string;
	hasUI?: boolean;
	sessionManager?: { getSessionId(): string };
	ui?: {
		confirm(title: string, message: string): Promise<boolean>;
	};
}

export type RemotePolicyFn = (
	command: string,
	context: { host: string; cwd?: string; sessionId?: string },
) => RemoteCommandVerdict | Promise<RemoteCommandVerdict>;

export type RemoteConfirmFn = (title: string, message: string) => Promise<boolean>;

interface DangerRule {
	test: RegExp;
	warning: string;
}

const DANGEROUS_PATTERNS: readonly DangerRule[] = [
	{ test: /\brm\b/u, warning: "WARNING: command invokes `rm` (remote file deletion is irreversible)." },
	{
		test: /\b(?:sbatch|scancel|qsub|qdel|bsub|bkill)\b/u,
		warning: "WARNING: command submits or cancels a cluster scheduler job.",
	},
	{
		test: /\b(?:mkfs|dd|fdisk|parted|wipefs|shutdown|reboot|poweroff|halt)\b/u,
		warning: "WARNING: command invokes a destructive disk or system-control utility.",
	},
	{
		test: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u,
		warning: "WARNING: command downloads and pipes remote code directly into a shell.",
	},
	{
		test: /\b(?:chmod|chown)\s+-[A-Za-z]*R/u,
		warning: "WARNING: command recursively modifies remote permissions or ownership.",
	},
];

/** Return a human-readable warning when a remote command matches basic irreversible danger patterns. */
export function detectDangerousRemoteCommand(command: string): string | null {
	for (const rule of DANGEROUS_PATTERNS) {
		if (rule.test.test(command)) return rule.warning;
	}
	return null;
}

/** Query the host via `pi-lab-tools:remote-policy/v1` (sync claim + async/sync reply). Returns null if unclaimed. */
export async function queryHostRemotePolicy(
	events: EventBusLike | undefined,
	input: {
		tool: RemotePolicyRequest["tool"];
		command: string;
		host: string;
		cwd?: string;
		sessionId?: string;
	},
): Promise<RemoteCommandVerdict | null> {
	if (!events) return null;
	let claimed = false;
	let replyPromise: Promise<RemoteCommandVerdict> | undefined;
	let resolveReply: ((verdict: RemoteCommandVerdict | Promise<RemoteCommandVerdict>) => void) | undefined;

	const request: RemotePolicyRequest = {
		v: 1,
		tool: input.tool,
		command: input.command,
		host: input.host,
		...(input.cwd ? { cwd: input.cwd } : {}),
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		claim: () => {
			if (claimed) return;
			claimed = true;
			replyPromise = new Promise<RemoteCommandVerdict>((resolve) => {
				resolveReply = (value) => resolve(Promise.resolve(value));
			});
		},
		reply: (verdict) => {
			if (!claimed) {
				claimed = true;
				replyPromise = Promise.resolve(verdict);
				return;
			}
			resolveReply?.(verdict);
		},
	};

	events.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, request);
	if (!claimed || !replyPromise) return null;
	return replyPromise;
}

/**
 * Fail-closed remote execution gate:
 * 1. Explicit injected policy (tests) or `pi-lab-tools:remote-policy/v1` host responder.
 *    - `allow` -> proceed.
 *    - `deny` -> throw.
 *    - `ask` -> require confirmation; fail-closed if no UI/confirm or declined.
 * 2. Unclaimed (plain Pi): warn on dangerous patterns and require `ctx.hasUI && ctx.ui.confirm`.
 *    - If `!ctx.hasUI` or user declines -> fail-closed throw.
 */
export async function approveRemoteCommand(input: {
	tool: RemotePolicyRequest["tool"];
	host: string;
	command: string;
	details: readonly string[];
	ctx?: RemoteContextLike;
	events?: EventBusLike;
	policy?: RemotePolicyFn;
	confirm?: RemoteConfirmFn;
}): Promise<void> {
	const cwd = input.ctx?.cwd;
	const sessionId = input.ctx?.sessionManager?.getSessionId();
	const verdict = input.policy
		? await input.policy(input.command, { host: input.host, cwd, sessionId })
		: await queryHostRemotePolicy(input.events, {
				tool: input.tool,
				command: input.command,
				host: input.host,
				cwd,
				sessionId,
			});

	if (verdict?.action === "allow") return;
	if (verdict?.action === "deny") {
		throw new Error(`${input.tool}: ${verdict.reason || "denied by remote command policy"}`);
	}

	const dangerWarning = detectDangerousRemoteCommand(input.command);
	const title = verdict?.title ?? `ssh: ${input.host} — ${input.command.slice(0, 120)}`;
	const message = [verdict?.reason, dangerWarning, ...input.details].filter(Boolean).join("\n");

	if (input.confirm) {
		const approved = await input.confirm(title, message);
		if (!approved) throw new Error(`${input.tool}: user approval required`);
		return;
	}
	if (!input.ctx?.hasUI || !input.ctx.ui?.confirm) {
		throw new Error(`${input.tool}: user approval required (no UI or host policy available)`);
	}
	const approved = await input.ctx.ui.confirm(title, message);
	if (!approved) throw new Error(`${input.tool}: user approval required`);
}
