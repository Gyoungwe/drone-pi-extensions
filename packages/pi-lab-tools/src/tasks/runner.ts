import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { writeFileAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";
import {
	type BackgroundTaskEvent,
	type BackgroundTaskStatus,
	type EventBusLike,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
} from "../contracts.js";
import {
	buildRemoteSshSpawn,
	isProcessGroupAlive,
	killProcessGroup,
	type TaskRunnerOptions,
	tryRemoteConnector,
	validateTaskWorkdir,
} from "./runner-process.js";
import {
	assertValidTaskId,
	computeElapsedMs,
	hasControlChars,
	type PersistedTaskRecord,
	readTaskRecord,
	sanitizeTaskText,
	sanitizeTaskTitle,
	taskMetaPath,
	taskOutputPath,
	toTaskSummary,
} from "./store-readonly.js";

export type { TaskRunnerOptions } from "./runner-process.js";

const MAX_LOG_BYTES = 4 * 1024 * 1024;
const OUTPUT_EVENT_THROTTLE_MS = 250;
const CANCEL_ESCALATE_MS = 350;
const REGISTRY_SYMBOL = Symbol.for("@gyoungwe/pi-lab-tools/background-tasks@1");

interface LiveTaskEntry {
	record: PersistedTaskRecord;
	child?: ChildProcess;
	remoteCancel?: () => Promise<void> | void;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	lastOutputEmitAt: number;
	logBytes: number;
	agentDir?: string;
	events?: EventBusLike;
	cancelRequested: boolean;
	cancelPromise?: Promise<void>;
	settled: boolean;
	exited: Promise<void>;
	resolveExited: () => void;
}

export interface StartTaskInput {
	title: string;
	command: string;
	host?: string;
	cwd?: string;
	timeoutSeconds?: number;
	sessionId?: string;
}

function getLiveRegistry(): Map<string, LiveTaskEntry> {
	const host = globalThis as Record<symbol, Map<string, LiveTaskEntry> | undefined>;
	const existing = host[REGISTRY_SYMBOL];
	if (existing) return existing;
	const created = new Map<string, LiveTaskEntry>();
	host[REGISTRY_SYMBOL] = created;
	return created;
}

function writeMeta(record: PersistedTaskRecord, agentDir?: string): void {
	writeFileAtomicSync(taskMetaPath(record.taskId, agentDir), `${JSON.stringify(record, null, 2)}\n`, {
		mkdir: true,
		verify: false,
	});
}

function emitTaskEvent(
	events: EventBusLike | undefined,
	record: PersistedTaskRecord,
	kind: BackgroundTaskEvent["kind"],
	outputPreview?: string,
): void {
	if (!events) return;
	const payload: BackgroundTaskEvent = {
		v: 1,
		kind,
		taskId: record.taskId,
		title: record.title,
		host: record.host,
		...(record.executionMode ? { executionMode: record.executionMode } : {}),
		status: record.status,
		startedAt: record.startedAt,
		...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
		elapsedMs: computeElapsedMs(record.startedAt, record.finishedAt),
		...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
		...(outputPreview ? { outputPreview } : {}),
	};
	events.emit(LAB_TOOLS_TASK_UPDATED_TOPIC, payload);
}

function appendSanitizedOutput(entry: LiveTaskEntry, chunk: string, home: string): void {
	const clean = sanitizeTaskText(chunk, home);
	if (!clean) return;
	const file = taskOutputPath(entry.record.taskId, entry.agentDir);
	if (entry.logBytes < MAX_LOG_BYTES) {
		mkdirSync(dirname(file), { recursive: true });
		appendFileSync(file, clean, "utf8");
		entry.logBytes = statSync(file).size;
	}
	const now = Date.now();
	if (!entry.settled && now - entry.lastOutputEmitAt >= OUTPUT_EVENT_THROTTLE_MS) {
		entry.lastOutputEmitAt = now;
		emitTaskEvent(entry.events, entry.record, "output", sanitizeTaskTitle(clean, 140, home));
	}
}

function finalizeTask(
	entry: LiveTaskEntry,
	status: Exclude<BackgroundTaskStatus, "running">,
	exitCode: number | null,
	timedOut = false,
): void {
	if (entry.settled) return;
	entry.settled = true;
	if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
	entry.timeoutTimer = undefined;
	entry.record = {
		...entry.record,
		status,
		exitCode,
		timedOut: timedOut || entry.record.timedOut,
		finishedAt: new Date().toISOString(),
	};
	writeMeta(entry.record, entry.agentDir);
	getLiveRegistry().delete(entry.record.taskId);
	emitTaskEvent(entry.events, entry.record, status);
	entry.resolveExited();
}

function attachChildLifecycle(entry: LiveTaskEntry, child: ChildProcess, home: string): void {
	entry.child = child;
	entry.record = { ...entry.record, pid: child.pid };
	writeMeta(entry.record, entry.agentDir);
	child.stdout?.on("data", (chunk: Buffer) => appendSanitizedOutput(entry, chunk.toString("utf8"), home));
	child.stderr?.on("data", (chunk: Buffer) => appendSanitizedOutput(entry, chunk.toString("utf8"), home));
	child.on("error", (err) => {
		appendSanitizedOutput(entry, `\n[spawn error] ${err.message}\n`, home);
		finalizeTask(entry, "failed", null);
	});
	child.on("close", (code) => {
		const status: Exclude<BackgroundTaskStatus, "running"> = entry.cancelRequested
			? "cancelled"
			: code === 0
				? "completed"
				: "failed";
		finalizeTask(entry, status, code ?? null);
	});
}

function createLiveEntry(
	record: PersistedTaskRecord,
	options: TaskRunnerOptions,
	timeoutSeconds: number | undefined,
	home: string,
): LiveTaskEntry {
	let resolveExited = () => undefined;
	const exited = new Promise<void>((res) => {
		resolveExited = () => {
			res();
			return undefined;
		};
	});
	const entry: LiveTaskEntry = {
		record,
		lastOutputEmitAt: 0,
		logBytes: 0,
		agentDir: options.agentDir,
		events: options.events,
		cancelRequested: false,
		settled: false,
		exited,
		resolveExited,
	};
	getLiveRegistry().set(record.taskId, entry);
	emitTaskEvent(options.events, record, "started");
	if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
		entry.timeoutTimer = setTimeout(() => {
			if (entry.settled) return;
			appendSanitizedOutput(entry, `\n[timeout after ${timeoutSeconds}s]\n`, home);
			void Promise.resolve(entry.remoteCancel?.()).catch(() => undefined);
			if (entry.child?.pid) killProcessGroup(entry.child.pid, "SIGKILL");
			finalizeTask(entry, "failed", null, true);
		}, timeoutSeconds * 1000);
		entry.timeoutTimer.unref?.();
	}
	return entry;
}

function persistAndRegisterLiveEntry(
	record: PersistedTaskRecord,
	options: TaskRunnerOptions,
	timeoutSeconds: number | undefined,
	home: string,
): LiveTaskEntry {
	writeMeta(record, options.agentDir);
	writeFileAtomicSync(taskOutputPath(record.taskId, options.agentDir), "", { mkdir: true, verify: false });
	return createLiveEntry(record, options, timeoutSeconds, home);
}

function prepareTaskRecord(
	input: StartTaskInput,
	home: string,
): { record: PersistedTaskRecord; rawCommand: string } {
	const host = (input.host?.trim() || "local").trim();
	if (hasControlChars(host)) throw new Error("task_start: host must not contain control characters.");
	if (input.cwd !== undefined && hasControlChars(input.cwd)) {
		throw new Error("task_start: cwd must not contain control characters.");
	}
	if (
		input.timeoutSeconds !== undefined &&
		(typeof input.timeoutSeconds !== "number" ||
			!Number.isSafeInteger(input.timeoutSeconds) ||
			input.timeoutSeconds < 1 ||
			input.timeoutSeconds > 86_400)
	) {
		throw new Error("task_start: timeoutSeconds must be an integer between 1 and 86400.");
	}
	const title = sanitizeTaskTitle(input.title, 120, home);
	if (!title) throw new Error("task_start: title is required.");
	const rawCommand = input.command.trim();
	if (!rawCommand) throw new Error("task_start: command is required.");
	const cwd =
		host === "local"
			? validateTaskWorkdir(input.cwd ?? process.cwd(), home)
			: sanitizeTaskTitle(input.cwd ?? ".", 512, home) || ".";
	return {
		rawCommand,
		record: {
			v: 1,
			taskId: `task-${randomUUID().slice(0, 10)}`,
			title,
			host,
			command: sanitizeTaskTitle(rawCommand, 300, home),
			cwd,
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
			status: "running",
			startedAt: new Date().toISOString(),
		},
	};
}

export async function startBackgroundTask(
	input: StartTaskInput,
	options: TaskRunnerOptions = {},
): Promise<PersistedTaskRecord> {
	const home = options.home ?? homedir();
	const { record, rawCommand } = prepareTaskRecord(input, home);

	if (record.host === "local") {
		const isWin = process.platform === "win32";
		const bin = isWin ? "cmd.exe" : "/bin/sh";
		const args = isWin ? ["/d", "/s", "/c", rawCommand] : ["-c", rawCommand];
		const localRecord: PersistedTaskRecord = { ...record, executionMode: "local" };
		const entry = persistAndRegisterLiveEntry(localRecord, options, input.timeoutSeconds, home);
		attachChildLifecycle(
			entry,
			spawn(bin, args, { cwd: localRecord.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] }),
			home,
		);
		return entry.record;
	}

	const remoteHandle = await tryRemoteConnector(options.events, record, rawCommand, input.timeoutSeconds);
	if (remoteHandle) {
		const hostRecord: PersistedTaskRecord = { ...record, executionMode: "host_managed" };
		const entry = persistAndRegisterLiveEntry(hostRecord, options, input.timeoutSeconds, home);
		entry.remoteCancel = remoteHandle.cancel;
		remoteHandle.done?.then(
			(res) => {
				if (res.output) appendSanitizedOutput(entry, res.output, home);
				finalizeTask(
					entry,
					res.status ?? (res.exitCode === 0 ? "completed" : "failed"),
					res.exitCode ?? null,
				);
			},
			(err) => {
				appendSanitizedOutput(
					entry,
					`\n[remote error] ${err instanceof Error ? err.message : String(err)}\n`,
					home,
				);
				finalizeTask(entry, "failed", null);
			},
		);
		return entry.record;
	}

	const { bin, args } = await buildRemoteSshSpawn(record.host, rawCommand, options);
	const sshRecord: PersistedTaskRecord = { ...record, executionMode: "direct_ssh" };
	const entry = persistAndRegisterLiveEntry(sshRecord, options, input.timeoutSeconds, home);
	attachChildLifecycle(entry, spawn(bin, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] }), home);
	return entry.record;
}

export async function cancelBackgroundTask(
	taskId: string,
	options: { events?: EventBusLike; agentDir?: string } = {},
): Promise<{ summary: ReturnType<typeof toTaskSummary>; alreadyTerminal: boolean }> {
	const safeTaskId = assertValidTaskId(taskId);
	const live = getLiveRegistry().get(safeTaskId);
	if (!live) {
		const stored = readTaskRecord(safeTaskId, options.agentDir);
		if (!stored) throw new Error(`Task not found: ${safeTaskId}`);
		if (stored.status !== "running") return { summary: toTaskSummary(stored), alreadyTerminal: true };
		if (stored.pid) killProcessGroup(stored.pid, "SIGTERM");
		const updated: PersistedTaskRecord = {
			...stored,
			status: "cancelled",
			finishedAt: new Date().toISOString(),
		};
		writeMeta(updated, options.agentDir);
		emitTaskEvent(options.events, updated, "cancelled");
		return { summary: toTaskSummary(updated), alreadyTerminal: false };
	}

	if (live.settled || live.record.status !== "running") {
		return { summary: toTaskSummary(live.record), alreadyTerminal: true };
	}
	if (live.cancelPromise) {
		await live.cancelPromise;
		return { summary: toTaskSummary(live.record), alreadyTerminal: true };
	}
	live.cancelRequested = true;
	live.cancelPromise = (async () => {
		const pid = live.child?.pid;
		if (live.remoteCancel) await live.remoteCancel();
		if (pid) {
			killProcessGroup(pid, "SIGTERM");
			const deadline = Date.now() + CANCEL_ESCALATE_MS;
			while (Date.now() < deadline && isProcessGroupAlive(pid)) {
				await new Promise((r) => setTimeout(r, 25));
			}
			if (isProcessGroupAlive(pid)) {
				killProcessGroup(pid, "SIGKILL");
				const killDeadline = Date.now() + 1500;
				while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
					await new Promise((r) => setTimeout(r, 20));
				}
			}
		}
		live.child?.stdout?.destroy();
		live.child?.stderr?.destroy();
		await Promise.race([live.exited, new Promise((r) => setTimeout(r, 300))]);
		finalizeTask(live, "cancelled", live.child?.exitCode ?? null);
	})();
	await live.cancelPromise;
	return { summary: toTaskSummary(live.record), alreadyTerminal: false };
}

export async function cancelAllLiveTasksForTests(): Promise<void> {
	const ids = [...getLiveRegistry().keys()];
	await Promise.all(ids.map((id) => cancelBackgroundTask(id)));
}
