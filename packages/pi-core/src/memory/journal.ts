import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { writeFileAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";
import { canonicalizePathSync, canonicalWorkspaceId, isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { defaultAgentDirectory } from "../settings.js";
import { isValidMemoryHost } from "./entries.js";
import { withMemoryDirLock } from "./lock.js";

/**
 * Track 3 — read-only research event projection. pi-lab-tools persists every background task as
 * `<agentDir>/pi-lab-tools/tasks/<taskId>/meta.json`; a 30-hour Slurm job may finish while no
 * session is open, so its terminal state is booked here on the next `session_start`, idempotently,
 * into `<agentDir>/pi-core/journal/<projectId>/` — never into the project (research Git) tree.
 */
export const JOURNAL_RECONCILED_TOPIC = "pi-core:journal.reconciled" as const;
export const JOBS_FILE = "jobs.jsonl";
export const SESSIONS_FILE = "sessions.json";
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const MAX_META_BYTES = 64 * 1024;
const MAX_JOB_ROWS = 2000;
const MAX_SESSIONS = 500;
const TASK_ID_RE = /^[A-Za-z0-9._-]{3,80}$/u;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

export interface JournalJobRow {
	v: 1;
	kind: "job.finished";
	key: string;
	taskId: string;
	host: string;
	status: "completed" | "failed" | "cancelled";
	exitCode: number | null;
	finishedAt: string;
	title: string;
	recordedAt: string;
}

export interface ReconcileResult {
	v: 1;
	projectId: string;
	journalDir: string;
	added: JournalJobRow[];
}

export interface ReconcileInput {
	projectPath: string;
	agentDir?: string;
	/** The current session: remembered so remote jobs it starts are attributed to this project later. */
	sessionId?: string;
	now?: () => Date;
}

/** Stable per-project id: the realpath's digest, so symlinked checkouts share one journal. */
export function journalProjectId(projectPath: string): string {
	const root = resolve(projectPath);
	const real = existsSync(root) ? realpathSync(root) : root;
	return sha256Hex(real).slice(0, 16);
}

function assertRealDir(path: string, realRoot: string): void {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (!st) {
		mkdirSync(path, { mode: 0o700 });
	} else if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`Refusing non-directory or symlinked journal path: ${path}`);
	}
	if (!isPathWithin(realpathSync(path), realRoot))
		throw new Error(`Journal path escapes the agent dir: ${path}`);
}

function findGitRoot(dir: string): string | undefined {
	let current = dir;
	for (;;) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function resolveRealSubdir(realRoot: string, segments: readonly string[]): string | undefined {
	let current = realRoot;
	for (const seg of segments) {
		current = join(current, seg);
		const st = lstatSync(current, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return undefined;
		const real = realpathSync(current);
		if (!isPathWithin(real, realRoot)) return undefined;
		current = real;
	}
	return current;
}

function isLocalProjectCwd(cwd: string, canonicalProject: string): boolean {
	if (!isAbsolute(cwd) || cwd.includes("\0")) return false;
	try {
		const realCwd = canonicalWorkspaceId(canonicalizePathSync(cwd));
		return isPathWithin(realCwd, canonicalProject);
	} catch {
		return false;
	}
}

function sanitizeSessionId(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed || trimmed.length > 256) return undefined;
	for (let i = 0; i < trimmed.length; i += 1) {
		const code = trimmed.charCodeAt(i);
		if (code < 32 || code === 127) return undefined;
	}
	return trimmed;
}

/** Create `<agentDir>/pi-core/journal/<projectId>` component by component, refusing symlinks and escapes. */
export function ensureJournalDir(agentDir: string, projectPath: string): string {
	const root = resolve(agentDir);
	mkdirSync(root, { recursive: true });
	const realRoot = realpathSync(root);
	const dir = join(root, "pi-core", "journal", journalProjectId(projectPath));
	// An agent dir inside a Git checkout (e.g. Pi opened in a repo-tracked home) would put the
	// journal under version control: refuse rather than pollute a research repository.
	const project = resolve(projectPath);
	const realProject = canonicalizePathSync(project);
	const gitRoot = findGitRoot(realProject);
	if (
		gitRoot &&
		(isPathWithin(dir, project) ||
			isPathWithin(realRoot, project) ||
			isPathWithin(realRoot, realProject) ||
			isPathWithin(realRoot, gitRoot))
	)
		throw new Error("Refusing a journal inside the project's Git tree");
	for (const part of [join(root, "pi-core"), join(root, "pi-core", "journal"), dir])
		assertRealDir(part, realRoot);
	return dir;
}

function readRegularFile(path: string, maxBytes: number): string | undefined {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return undefined;
	return readFileSync(path, "utf8");
}

function cleanTitle(value: unknown): string {
	if (typeof value !== "string") return "";
	const redacted = redactSecrets(value, undefined, "[redacted]", { highEntropy: false });
	let out = "";
	for (const ch of redacted) out += ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch;
	out = out.replaceAll(/\s+/gu, " ").trim();
	return out.length > 120 ? `${out.slice(0, 119)}…` : out;
}

interface TaskMeta {
	taskId: string;
	host: string;
	cwd: string;
	sessionId?: string;
	status: JournalJobRow["status"];
	finishedAt: string;
	exitCode: number | null;
	title: string;
}

function readTaskMeta(tasksRoot: string, taskId: string): TaskMeta | undefined {
	const raw = readRegularFile(join(tasksRoot, taskId, "meta.json"), MAX_META_BYTES);
	if (!raw) return undefined;
	let data: Record<string, unknown>;
	try {
		data = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	if (
		data?.v !== 1 ||
		data.taskId !== taskId ||
		typeof data.status !== "string" ||
		!TERMINAL.has(data.status)
	)
		return undefined;
	if (
		typeof data.finishedAt !== "string" ||
		!ISO_TIMESTAMP_RE.test(data.finishedAt) ||
		!Number.isFinite(Date.parse(data.finishedAt))
	)
		return undefined;
	if (typeof data.cwd !== "string" || typeof data.host !== "string") return undefined;
	const host = data.host === "local" || isValidMemoryHost(data.host) ? data.host : "unknown";
	return {
		taskId,
		host,
		cwd: data.cwd,
		...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
		status: data.status as JournalJobRow["status"],
		finishedAt: data.finishedAt,
		exitCode: typeof data.exitCode === "number" && Number.isInteger(data.exitCode) ? data.exitCode : null,
		title: cleanTitle(data.title),
	};
}

function readJobRows(dir: string): JournalJobRow[] {
	const text = readRegularFile(join(dir, JOBS_FILE), 16 * 1024 * 1024) ?? "";
	const rows: JournalJobRow[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as JournalJobRow;
			if (row?.v === 1 && row.kind === "job.finished" && typeof row.key === "string") rows.push(row);
		} catch {
			// A torn last line from a crash is skipped; the next append rewrites nothing else.
		}
	}
	return rows;
}

function readSessions(dir: string): string[] {
	try {
		const parsed = JSON.parse(readRegularFile(join(dir, SESSIONS_FILE), 256 * 1024) ?? "[]") as unknown;
		return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
	} catch {
		return [];
	}
}

function assertWritableFile(path: string): void {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile()))
		throw new Error(`Refusing non-regular or symlinked journal file: ${path}`);
}

/** All finished pi-lab-tools tasks of this project not yet in its journal (read-only on pi-lab-tools). */
export function reconcileOfflineJobs(input: ReconcileInput): ReconcileResult {
	const agentDir = resolve(input.agentDir ?? defaultAgentDirectory());
	const projectPath = resolve(input.projectPath);
	const canonicalProject = canonicalWorkspaceId(canonicalizePathSync(projectPath));
	const dir = ensureJournalDir(agentDir, projectPath);
	const realAgentDir = realpathSync(agentDir);
	const projectId = journalProjectId(projectPath);
	const sessionId = sanitizeSessionId(input.sessionId);
	return withMemoryDirLock(dir, () => {
		const sessionsPath = join(dir, SESSIONS_FILE);
		const sessions = readSessions(dir);
		if (sessionId && !sessions.includes(sessionId)) {
			assertWritableFile(sessionsPath);
			sessions.push(sessionId);
			writeFileAtomicSync(sessionsPath, `${JSON.stringify(sessions.slice(-MAX_SESSIONS))}\n`, {
				mode: 0o600,
				exactMode: true,
				verify: false,
			});
		}
		const known = new Set(sessions);
		const tasksRoot = resolveRealSubdir(realAgentDir, ["pi-lab-tools", "tasks"]);
		if (!tasksRoot) return { v: 1, projectId, journalDir: dir, added: [] };
		const rows = readJobRows(dir);
		const seen = new Set(rows.map((r) => r.key));
		const recordedAt = (input.now?.() ?? new Date()).toISOString();
		const added: JournalJobRow[] = [];
		for (const entry of readdirSync(tasksRoot, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			if (
				!entry.isDirectory() ||
				entry.isSymbolicLink() ||
				!TASK_ID_RE.test(entry.name) ||
				entry.name.includes("..")
			)
				continue;
			const meta = readTaskMeta(tasksRoot, entry.name);
			if (!meta) continue;
			const local = meta.host === "local" && isLocalProjectCwd(meta.cwd, canonicalProject);
			if (!local && !(meta.sessionId && known.has(meta.sessionId))) continue;
			const key = `${meta.taskId}@${meta.finishedAt}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const { cwd: _cwd, sessionId: _sid, ...rest } = meta;
			added.push({ v: 1, kind: "job.finished", key, ...rest, recordedAt });
		}
		if (added.length === 0) return { v: 1, projectId, journalDir: dir, added };
		const jobsPath = join(dir, JOBS_FILE);
		assertWritableFile(jobsPath);
		const kept = [...rows, ...added].slice(-MAX_JOB_ROWS).map((r) => JSON.stringify(r));
		writeFileAtomicSync(jobsPath, `${kept.join("\n")}\n`, {
			mode: 0o600,
			exactMode: true,
			verify: false,
		});
		return { v: 1, projectId, journalDir: dir, added };
	});
}

/** The booked job rows of a project, oldest first (empty when nothing was reconciled yet). */
export function readJobJournal(projectPath: string, agentDir?: string): JournalJobRow[] {
	const root = resolve(agentDir ?? defaultAgentDirectory());
	if (!existsSync(root)) return [];
	const dir = resolveRealSubdir(realpathSync(root), ["pi-core", "journal", journalProjectId(projectPath)]);
	return dir ? readJobRows(dir) : [];
}
