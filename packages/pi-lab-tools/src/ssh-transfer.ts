import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "@gyoungwe/node-runtime/schema";
import {
	DATA_COMPUTE_NAMESPACE,
	type EventBusLike,
	LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	LAB_TOOLS_SSH_UPLOAD_TOPIC,
	MAX_SSH_TRANSFER_BYTES,
	type SshTransferDirection,
	type SshTransferRequest,
	type SshTransferResult,
	type SshTransferToolDetails,
} from "./contracts.js";
import type { RemoteContextLike } from "./remote-policy.js";

export const DEFAULT_SSH_TRANSFER_TIMEOUT_MS = 120_000;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

const HOST_NAME_RE = /^[A-Za-z0-9._:%\-[\]]+$/u;
const LOCAL_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;
const REMOTE_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/u;
const REMOTE_SHELL_META_RE = /[`$|&;><(){}\\'"*?[\]!#]/u;

export interface SshTransferToolOptions {
	events?: EventBusLike;
	timeoutMs?: number;
}

const sshTransferParams = Type.Object(
	{
		host: Type.String({
			minLength: 1,
			maxLength: 255,
			description: "Registered SSH host alias or hostname (cannot be 'local')",
		}),
		localPath: Type.String({
			minLength: 1,
			maxLength: 4096,
			description: "Local file path (relative to cwd or absolute, no '..' or control characters)",
		}),
		remotePath: Type.String({
			minLength: 1,
			maxLength: 4096,
			description:
				"Remote file path starting with / or ~/ (no '..', control characters, or shell metacharacters)",
		}),
		maxBytes: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: MAX_SSH_TRANSFER_BYTES,
				description: "Optional maximum transfer size in bytes (<= 52428800, 50 MiB)",
			}),
		),
	},
	{ additionalProperties: false },
);

export type SshTransferParams = Static<typeof sshTransferParams>;

interface ValidatedTransferParams {
	host: string;
	localPath: string;
	remotePath: string;
	maxBytes?: number;
}

const MAX_HOST_CHARS = 255;
const MAX_PATH_CHARS = 4096;

function validateHostField(toolName: "ssh_upload" | "ssh_download", raw: unknown): string {
	if (typeof raw !== "string") throw new Error(`${toolName}: host must not be empty`);
	if (hasControlChar(raw)) throw new Error(`${toolName}: host contains control characters`);
	const host = raw.trim();
	if (!host) throw new Error(`${toolName}: host must not be empty`);
	if (host.length > MAX_HOST_CHARS) {
		throw new Error(`${toolName}: host exceeds maximum length of ${MAX_HOST_CHARS} characters`);
	}
	if (host.toLowerCase() === "local") {
		throw new Error(`${toolName}: host "local" is not allowed; specify a registered remote SSH host`);
	}
	if (host.startsWith("-") || !HOST_NAME_RE.test(host)) {
		throw new Error(`${toolName}: invalid host (use a registered host alias, hostname, or IP literal)`);
	}
	return host;
}

function validatePaths(
	toolName: "ssh_upload" | "ssh_download",
	rawLocal: unknown,
	rawRemote: unknown,
): { localPath: string; remotePath: string } {
	if (typeof rawLocal !== "string") throw new Error(`${toolName}: localPath must not be empty`);
	if (hasControlChar(rawLocal)) {
		throw new Error(`${toolName}: localPath contains control characters`);
	}
	const localPath = rawLocal.trim();
	if (!localPath) throw new Error(`${toolName}: localPath must not be empty`);
	if (localPath.length > MAX_PATH_CHARS) {
		throw new Error(`${toolName}: localPath exceeds maximum length of ${MAX_PATH_CHARS} characters`);
	}
	if (LOCAL_TRAVERSAL_RE.test(localPath)) {
		throw new Error(`${toolName}: localPath must not contain '..' path traversal segments`);
	}

	if (typeof rawRemote !== "string") throw new Error(`${toolName}: remotePath must not be empty`);
	if (hasControlChar(rawRemote)) {
		throw new Error(`${toolName}: remotePath contains control characters`);
	}
	const remotePath = rawRemote.trim();
	if (!remotePath) throw new Error(`${toolName}: remotePath must not be empty`);
	if (remotePath.length > MAX_PATH_CHARS) {
		throw new Error(`${toolName}: remotePath exceeds maximum length of ${MAX_PATH_CHARS} characters`);
	}
	if (!remotePath.startsWith("/") && !remotePath.startsWith("~/")) {
		throw new Error(`${toolName}: remotePath must start with '/' or '~/'`);
	}
	if (REMOTE_TRAVERSAL_RE.test(remotePath)) {
		throw new Error(`${toolName}: remotePath must not contain '..' path traversal segments`);
	}
	if (REMOTE_SHELL_META_RE.test(remotePath)) {
		throw new Error(`${toolName}: remotePath contains forbidden shell metacharacters`);
	}
	return { localPath, remotePath };
}

/** Front-end defensive validation before dispatching an SSH file transfer request to the host bridge. */
export function validateSshTransferParams(
	toolName: "ssh_upload" | "ssh_download",
	params: SshTransferParams,
): ValidatedTransferParams {
	if (!params || typeof params !== "object") {
		throw new Error(`${toolName}: parameters must be an object`);
	}
	const host = validateHostField(toolName, params.host);
	const { localPath, remotePath } = validatePaths(toolName, params.localPath, params.remotePath);
	if (params.maxBytes !== undefined) {
		if (!Number.isInteger(params.maxBytes) || params.maxBytes < 1) {
			throw new Error(`${toolName}: maxBytes must be a positive integer`);
		}
		if (params.maxBytes > MAX_SSH_TRANSFER_BYTES) {
			throw new Error(
				`${toolName}: maxBytes exceeds maximum limit of ${MAX_SSH_TRANSFER_BYTES} bytes (50 MiB)`,
			);
		}
	}
	return {
		host,
		localPath,
		remotePath,
		...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
	};
}

function requestHostTransfer(
	events: EventBusLike,
	topic: typeof LAB_TOOLS_SSH_UPLOAD_TOPIC | typeof LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	toolName: "ssh_upload" | "ssh_download",
	payload: Omit<SshTransferRequest, "claim" | "reply">,
	options: { signal?: AbortSignal; timeoutMs: number },
): Promise<SshTransferResult> {
	return new Promise<SshTransferResult>((resolve, reject) => {
		let claimed = false;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		};
		const finishResolve = (value: SshTransferResult) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(value);
		};
		const finishReject = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const onAbort = () => finishReject(new Error(`${toolName}: operation aborted`));
		if (options.signal?.aborted) {
			onAbort();
			return;
		}
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const timeoutMs =
			Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
				? options.timeoutMs
				: DEFAULT_SSH_TRANSFER_TIMEOUT_MS;
		const request: SshTransferRequest = {
			...payload,
			claim: () => {
				if (claimed || settled) return;
				claimed = true;
				timer = setTimeout(() => {
					finishReject(new Error(`${toolName}: host transfer timed out after ${timeoutMs} ms`));
				}, timeoutMs);
			},
			reply: (result) => {
				if (settled) return;
				claimed = true;
				Promise.resolve(result).then(finishResolve, (err: unknown) => {
					finishReject(err instanceof Error ? err : new Error(`${toolName}: ${String(err)}`));
				});
			},
		};

		try {
			events.emit(topic, request);
		} catch (err) {
			finishReject(err instanceof Error ? err : new Error(`${toolName}: ${String(err)}`));
			return;
		}
		if (!claimed && !settled) {
			finishReject(
				new Error(
					`${toolName}: no host responder claimed ${topic}. Native SSH file transfer requires a configured host bridge; in standalone Pi CLI use local scp or rsync instead.`,
				),
			);
		}
	});
}

async function executeSshTransfer(
	direction: SshTransferDirection,
	options: SshTransferToolOptions,
	rawParams: SshTransferParams,
	signal: AbortSignal | undefined,
	ctx: unknown,
): Promise<AgentToolResult<SshTransferToolDetails>> {
	const toolName = direction === "upload" ? "ssh_upload" : "ssh_download";
	const topic = direction === "upload" ? LAB_TOOLS_SSH_UPLOAD_TOPIC : LAB_TOOLS_SSH_DOWNLOAD_TOPIC;
	if (signal?.aborted) throw new Error(`${toolName}: operation aborted`);
	const validated = validateSshTransferParams(toolName, rawParams);
	if (!options.events) {
		throw new Error(
			`${toolName}: event bus unavailable for ${topic}. Configure a host bridge or use local scp/rsync instead.`,
		);
	}
	const remoteCtx = ctx as RemoteContextLike | undefined;
	const cwd = remoteCtx?.cwd;
	const sessionId = remoteCtx?.sessionManager?.getSessionId();
	const result = await requestHostTransfer(
		options.events,
		topic,
		toolName,
		{
			v: 1,
			host: validated.host,
			localPath: validated.localPath,
			remotePath: validated.remotePath,
			...(cwd ? { cwd } : {}),
			...(sessionId ? { sessionId } : {}),
			...(validated.maxBytes !== undefined ? { maxBytes: validated.maxBytes } : {}),
		},
		{ signal, timeoutMs: options.timeoutMs ?? DEFAULT_SSH_TRANSFER_TIMEOUT_MS },
	);

	if (!result || typeof result !== "object") {
		throw new Error(`${toolName}: host responder returned an invalid transfer result`);
	}
	if (!result.ok) {
		throw new Error(`${toolName} [${result.code}]: ${result.error}`);
	}

	const summary =
		direction === "upload"
			? `Uploaded ${result.localPath} -> ${result.host}:${result.remotePath} (${result.bytes} bytes, sha256=${result.sha256})`
			: `Downloaded ${result.host}:${result.remotePath} -> ${result.localPath} (${result.bytes} bytes, sha256=${result.sha256})`;

	return {
		content: [{ type: "text", text: summary }],
		details: {
			v: 1,
			direction: result.direction,
			host: result.host,
			localPath: result.localPath,
			remotePath: result.remotePath,
			bytes: result.bytes,
			sha256: result.sha256,
		},
	};
}

export function makeSshUploadTool(
	options: SshTransferToolOptions = {},
): ToolDefinition<typeof sshTransferParams, SshTransferToolDetails> {
	return {
		name: "ssh_upload",
		label: "SSH Upload",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
		description:
			"Upload a local file directly to a registered remote SSH host via native SFTP/SCP bridge (<= 50 MiB, zero Base64 in context). Returns bytes transferred and SHA-256 digest.（原生SSH上传文件）",
		promptSnippet: "ssh_upload({host, localPath, remotePath, maxBytes?})",
		promptGuidelines: [
			"Prefer ssh_upload over Base64 or inline heredocs when transferring scripts or data files to a remote SSH host.",
			"Specify a registered remote host alias (never 'local') and a remotePath starting with '/' or '~/'.",
		],
		parameters: sshTransferParams,
		execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
			executeSshTransfer("upload", options, params, signal, ctx),
	};
}

export function makeSshDownloadTool(
	options: SshTransferToolOptions = {},
): ToolDefinition<typeof sshTransferParams, SshTransferToolDetails> {
	return {
		name: "ssh_download",
		label: "SSH Download",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
		description:
			"Download a file directly from a registered remote SSH host to the local workspace via native SFTP/SCP bridge (<= 50 MiB, zero Base64 in context). Returns bytes transferred and SHA-256 digest.（原生SSH下载文件）",
		promptSnippet: "ssh_download({host, localPath, remotePath, maxBytes?})",
		promptGuidelines: [
			"Prefer ssh_download over Base64 or stdout dumping when retrieving figures, tables, or result files from a remote SSH host.",
			"Specify a registered remote host alias (never 'local') and a remotePath starting with '/' or '~/'.",
		],
		parameters: sshTransferParams,
		execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
			executeSshTransfer("download", options, params, signal, ctx),
	};
}
