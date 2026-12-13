import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonSafe } from "@gyoungwe/node-runtime/json-guard";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { resolvePiAgentDir } from "@gyoungwe/node-runtime/pi-settings";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";
import { boundedUtf8 } from "@gyoungwe/node-runtime/utf8";
import type { BackgroundTaskStatus, BackgroundTaskSummary } from "../contracts.js";

export interface PersistedTaskRecord {
	v: 1;
	taskId: string;
	title: string;
	host: string;
	command: string;
	cwd: string;
	sessionId?: string;
	pid?: number;
	status: BackgroundTaskStatus;
	startedAt: string;
	finishedAt?: string;
	exitCode?: number | null;
	timedOut?: boolean;
}

export interface TaskOutputPage {
	output: string;
	cursor: number;
	nextCursor: number;
	totalBytes: number;
	hasMore: boolean;
	truncated: boolean;
}

const DEFAULT_TAIL_BYTES = 16 * 1024;
const MAX_TAIL_BYTES = 64 * 1024;
const MIN_TAIL_BYTES = 64;
const MAX_TITLE_LENGTH = 120;

const SECRET_ASSIGN_RE =
	/\b[A-Za-z0-9_.-]*(?:token|password|passwd|secret|api[-_]?key|auth(?:orization)?|cookie|credential|private[-_]?key)["']?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu;
const SECRET_FLAG_RE = /(?:--?(?:password|passwd|token|secret|api-key))\s+(?:"[^"]*"|'[^']*'|\S+)/giu;
const URL_CRED_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
const KNOWN_TOKEN_RE =
	/\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|Basic\s+[A-Za-z0-9+/=]{12,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{12,})/giu;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;
const PATH_TOKEN_RE = /(?:~\/[A-Za-z0-9._~+-]+|\/[A-Za-z0-9._-]+)(?:\/[A-Za-z0-9._~+-]+)*/gu;

function stripControlChars(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
			out += value[i];
		}
	}
	return out;
}

export function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return false;
}

export function resolveTasksDir(agentDirOverride?: string): string {
	const agentDir = resolvePiAgentDir(process.env, agentDirOverride);
	return join(agentDir, "pi-lab-tools", "tasks");
}

export function taskMetaPath(taskId: string, agentDirOverride?: string): string {
	return join(resolveTasksDir(agentDirOverride), taskId, "meta.json");
}

export function taskOutputPath(taskId: string, agentDirOverride?: string): string {
	return join(resolveTasksDir(agentDirOverride), taskId, "output.log");
}

function redactSensitivePaths(text: string, home = homedir()): string {
	return text.replaceAll(PATH_TOKEN_RE, (candidate) => {
		const expanded = candidate.startsWith("~/") ? `${home}/${candidate.slice(2)}` : candidate;
		return isSensitivePath(expanded, home) ? "[redacted-path]" : candidate;
	});
}

/** Redacts secrets and sensitive paths while preserving newlines for task output logs. */
export function sanitizeTaskText(value: string, home = homedir()): string {
	const redacted = value
		.replaceAll(PEM_KEY_RE, "[redacted-private-key]")
		.replaceAll(URL_CRED_RE, "$1[redacted]@")
		.replaceAll(KNOWN_TOKEN_RE, "[redacted]")
		.replaceAll(SECRET_ASSIGN_RE, "credential=[redacted]")
		.replaceAll(SECRET_FLAG_RE, "--secret [redacted]");
	return redactSensitivePaths(redacted, home);
}

/** Normalizes a task title or command preview into a concise single-line sanitized string. */
export function sanitizeTaskTitle(value: string, maxLength = MAX_TITLE_LENGTH, home = homedir()): string {
	const compact = stripControlChars(sanitizeTaskText(value, home))
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(/\s+/gu, " ")
		.trim();
	if (compact.length <= maxLength) return compact;
	return `${compact.slice(0, maxLength - 1).trimEnd()}…`;
}

export function computeElapsedMs(startedAt: string, finishedAt?: string): number {
	const start = Date.parse(startedAt);
	if (!Number.isFinite(start)) return 0;
	const end = finishedAt ? Date.parse(finishedAt) : Date.now();
	return Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

export function toTaskSummary(record: PersistedTaskRecord): BackgroundTaskSummary {
	return {
		taskId: record.taskId,
		title: sanitizeTaskTitle(record.title, MAX_TITLE_LENGTH),
		host: record.host,
		command: sanitizeTaskTitle(record.command, 300),
		cwd: sanitizeTaskTitle(record.cwd, 512),
		status: record.status,
		startedAt: record.startedAt,
		...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
		elapsedMs: computeElapsedMs(record.startedAt, record.finishedAt),
		...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
	};
}

function isValidTaskId(taskId: string): boolean {
	return /^[A-Za-z0-9._-]{3,80}$/u.test(taskId) && !taskId.includes("..");
}

export function assertValidTaskId(taskId: unknown): string {
	if (typeof taskId !== "string" || !isValidTaskId(taskId)) {
		throw new Error("Invalid taskId.");
	}
	return taskId;
}

export function readTaskRecord(taskId: string, agentDirOverride?: string): PersistedTaskRecord | undefined {
	if (!isValidTaskId(taskId)) return undefined;
	const raw = readJsonSafe<Partial<PersistedTaskRecord>>(taskMetaPath(taskId, agentDirOverride));
	if (raw?.v !== 1 || typeof raw.taskId !== "string" || typeof raw.status !== "string") {
		return undefined;
	}
	return raw as PersistedTaskRecord;
}

export function listTaskRecords(
	options: { status?: "running" | "all"; cwd?: string; sessionId?: string } = {},
	agentDirOverride?: string,
): PersistedTaskRecord[] {
	const root = resolveTasksDir(agentDirOverride);
	if (!existsSync(root)) return [];
	const entries = readdirSync(root, { withFileTypes: true });
	const records: PersistedTaskRecord[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const rec = readTaskRecord(entry.name, agentDirOverride);
		if (!rec) continue;
		if (options.status === "running" && rec.status !== "running") continue;
		if (options.sessionId && rec.sessionId && rec.sessionId !== options.sessionId) continue;
		const sameSession = Boolean(options.sessionId && rec.sessionId === options.sessionId);
		if (
			options.cwd &&
			!sameSession &&
			rec.cwd !== options.cwd &&
			!(rec.host === "local" && isPathWithin(rec.cwd, options.cwd))
		) {
			continue;
		}
		records.push(rec);
	}
	return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function alignUtf8Start(buffer: Buffer, offset: number): number {
	let pos = Math.max(0, Math.min(buffer.length, Math.trunc(offset)));
	while (pos < buffer.length && (buffer.readUInt8(pos) & 0xc0) === 0x80) pos += 1;
	return pos;
}

function alignUtf8End(buffer: Buffer, start: number, maxEnd: number): number {
	let end = Math.max(start, Math.min(buffer.length, maxEnd));
	if (end < buffer.length) {
		while (end > start && (buffer.readUInt8(end) & 0xc0) === 0x80) end -= 1;
	}
	return end;
}

export function readTaskOutputPage(
	taskId: string,
	options: { cursor?: number; tailBytes?: number } = {},
	agentDirOverride?: string,
): TaskOutputPage {
	assertValidTaskId(taskId);
	if (
		options.cursor !== undefined &&
		(typeof options.cursor !== "number" || !Number.isSafeInteger(options.cursor) || options.cursor < 0)
	) {
		throw new Error("task_read: cursor must be a non-negative integer.");
	}
	if (
		options.tailBytes !== undefined &&
		(typeof options.tailBytes !== "number" ||
			!Number.isSafeInteger(options.tailBytes) ||
			options.tailBytes < MIN_TAIL_BYTES ||
			options.tailBytes > MAX_TAIL_BYTES)
	) {
		throw new Error(
			`task_read: tailBytes must be an integer between ${MIN_TAIL_BYTES} and ${MAX_TAIL_BYTES}.`,
		);
	}
	const file = taskOutputPath(taskId, agentDirOverride);
	if (!existsSync(file)) {
		return { output: "", cursor: 0, nextCursor: 0, totalBytes: 0, hasMore: false, truncated: false };
	}
	const limit = options.tailBytes ?? DEFAULT_TAIL_BYTES;
	const rawBytes = readFileSync(file);
	const totalBytes = rawBytes.length;
	if (options.cursor !== undefined) {
		const start = alignUtf8Start(rawBytes, options.cursor);
		const rawEnd = alignUtf8End(rawBytes, start, Math.min(totalBytes, start + limit));
		const rawSlice = rawBytes.subarray(start, rawEnd).toString("utf8");
		const output = boundedUtf8(sanitizeTaskText(rawSlice), limit);
		return {
			output,
			cursor: start,
			nextCursor: rawEnd,
			totalBytes,
			hasMore: rawEnd < totalBytes,
			truncated: rawEnd < totalBytes,
		};
	}
	const start = alignUtf8Start(rawBytes, Math.max(0, totalBytes - limit));
	const rawSlice = rawBytes.subarray(start).toString("utf8");
	const output = boundedUtf8(sanitizeTaskText(rawSlice), limit);
	return {
		output,
		cursor: start,
		nextCursor: totalBytes,
		totalBytes,
		hasMore: false,
		truncated: start > 0,
	};
}
