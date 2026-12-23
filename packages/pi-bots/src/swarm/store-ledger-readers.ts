import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import type { BotMessageEnvelope, BotMessageKind, HandoffRecord, RunRecord, RunState } from "../types.js";
import { normalizeHandoffRecord } from "../types-receipt.js";
import {
	areSameProjectDirsSync,
	asRec,
	asStr,
	isMarkedIsolated,
	MAX_HANDOFF_LEDGER_BYTES,
	MAX_MESSAGES_LEDGER_BYTES,
	MAX_RUNS_LEDGER_BYTES,
	type Rec,
	readJsonBoundedSync,
	resolveExistingStoreDir,
	resolveSafeDir,
	type StoreReadDiagnostic,
} from "./store-readonly-io.js";

export interface ReadRunsLedgerOptions {
	readonly maxBytes?: number;
	readonly includeIsolated?: boolean;
	readonly sessionIds?: ReadonlySet<string>;
	readonly parentSessionId?: string;
	readonly projectDir?: string;
}

export interface RunsLedgerReadResult {
	readonly ok: boolean;
	readonly runs: readonly RunRecord[];
	readonly diagnostics: readonly StoreReadDiagnostic[];
}
export interface ReadHandoffEntryOptions {
	readonly maxBytes?: number;
	readonly includeIsolated?: boolean;
	readonly expectedRunId?: string;
}
export interface HandoffEntryReadResult {
	readonly ok: boolean;
	readonly handoff?: HandoffRecord;
	readonly isolated?: boolean;
	readonly diagnostics: readonly StoreReadDiagnostic[];
}

export interface ReadHandoffsLedgerOptions {
	readonly maxBytesPerFile?: number;
	readonly includeIsolated?: boolean;
	readonly runId?: string;
	readonly botId?: string;
	readonly isReview?: boolean;
}
export interface HandoffsLedgerReadResult {
	readonly ok: boolean;
	readonly handoffs: readonly HandoffRecord[];
	readonly diagnostics: readonly StoreReadDiagnostic[];
}
export interface ReadMessagesLedgerOptions {
	readonly maxBytes?: number;
	readonly includeIsolated?: boolean;
	readonly kind?: BotMessageKind;
	readonly from?: string;
	readonly to?: string;
	readonly runId?: string;
	readonly handoffId?: string;
}
export interface MessagesLedgerReadResult {
	readonly ok: boolean;
	readonly messages: readonly BotMessageEnvelope[];
	readonly diagnostics: readonly StoreReadDiagnostic[];
}
export interface ReadBotRuntimeLedgerOptions {
	readonly includeRuns?: boolean;
	readonly includeHandoffs?: boolean;
	readonly includeMessages?: boolean;
	readonly includeIsolated?: boolean;
	readonly projectDir?: string;
	readonly parentSessionId?: string;
}
export interface BotRuntimeLedgerResult {
	readonly ok: boolean;
	readonly runs: readonly RunRecord[];
	readonly handoffs: readonly HandoffRecord[];
	readonly messages: readonly BotMessageEnvelope[];
	readonly diagnostics: readonly StoreReadDiagnostic[];
}

const VALID_RUN_STATES = new Set<RunState>([
	"queued",
	"running",
	"parked",
	"needs_input",
	"paused",
	"finished",
	"cancelled",
]);

function normalizeRunState(rawState: unknown, rawStatus: unknown): RunState {
	if (typeof rawState === "string" && VALID_RUN_STATES.has(rawState as RunState)) return rawState as RunState;
	if (rawStatus === "aborted") return "cancelled";
	if (rawStatus === "completed" || rawStatus === "failed") return "finished";
	return "running";
}

function isRunRecordBase(raw: Rec): raw is Rec & RunRecord {
	return typeof raw.runId === "string" && typeof raw.sessionId === "string";
}

function parseSafeRunEntry(value: unknown, includeIsolated: boolean): RunRecord | undefined {
	const raw = asRec(value);
	if (!raw || (!includeIsolated && isMarkedIsolated(raw)) || !isRunRecordBase(raw)) return undefined;
	const runId = asStr(raw.runId);
	const sessionId = asStr(raw.sessionId);
	if (!runId || !sessionId) return undefined;
	const revision =
		typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
			? raw.revision
			: 0;
	const tokenUsage =
		typeof raw.tokenUsage === "number" && Number.isFinite(raw.tokenUsage) && raw.tokenUsage >= 0
			? raw.tokenUsage
			: 0;
	return { ...raw, runId, sessionId, state: normalizeRunState(raw.state, raw.status), revision, tokenUsage };
}

function pushDiag(
	diagnostics: StoreReadDiagnostic[],
	code: StoreReadDiagnostic["code"],
	filePath: string,
	maxBytes: number,
	message: string,
): { readonly ok: false } {
	diagnostics.push({ code, filePath, maxBytes, message });
	return { ok: false };
}

function resolveHandoffsDir(
	agentDir: string | undefined,
	maxBytes: number,
	diagnostics: StoreReadDiagnostic[],
):
	| { readonly ok: true; readonly missing: true }
	| { readonly ok: true; readonly missing: false; readonly handoffsDir: string }
	| { readonly ok: false } {
	const dirRes = resolveExistingStoreDir(agentDir, maxBytes, diagnostics);
	if (!dirRes.ok) return { ok: false };
	if (dirRes.missing) return { ok: true, missing: true };
	const rawDir = join(dirRes.storeDir, "handoffs");
	const st = lstatSync(rawDir, { throwIfNoEntry: false });
	if (!st) return { ok: true, missing: true };
	if (st.isSymbolicLink() || !st.isDirectory()) {
		return pushDiag(diagnostics, "unsafe_path", rawDir, maxBytes, "Unsafe handoffs dir");
	}
	const handoffsDir = resolveSafeDir(rawDir);
	if (!handoffsDir || !isPathWithin(handoffsDir, dirRes.storeDir)) {
		return pushDiag(diagnostics, "unsafe_path", rawDir, maxBytes, "Handoffs dir escaped store root");
	}
	return { ok: true, missing: false, handoffsDir };
}

/** Bounded, symlink-safe, read-only reader for `<agentDir>/pi-bots/runs.json`. */
export function readRunsLedger(agentDir?: string, options: ReadRunsLedgerOptions = {}): RunsLedgerReadResult {
	const maxBytes = options.maxBytes ?? MAX_RUNS_LEDGER_BYTES;
	const diagnostics: StoreReadDiagnostic[] = [];
	const dirRes = resolveExistingStoreDir(agentDir, maxBytes, diagnostics);
	if (!dirRes.ok) return { ok: false, runs: [], diagnostics };
	if (dirRes.missing) return { ok: true, runs: [], diagnostics };
	const runsPath = join(dirRes.storeDir, "runs.json");
	const read = readJsonBoundedSync(runsPath, maxBytes, diagnostics);
	if (!read.ok) return { ok: false, runs: [], diagnostics };
	if (read.missing) return { ok: true, runs: [], diagnostics };
	const root = asRec(read.value);
	const runsObj = asRec(root?.runs);
	if (root?.v !== 1 || !runsObj) {
		pushDiag(diagnostics, "read_failed", runsPath, maxBytes, "Invalid runs.json index structure");
		return { ok: false, runs: [], diagnostics };
	}
	const includeIsolated = options.includeIsolated === true;
	const runs: RunRecord[] = [];
	for (const entry of Object.values(runsObj)) {
		const record = parseSafeRunEntry(entry, includeIsolated);
		if (!record) continue;
		if (options.sessionIds && !options.sessionIds.has(record.sessionId)) continue;
		if (options.parentSessionId && record.parentSessionId !== options.parentSessionId) continue;
		if (options.projectDir && (!record.cwd || !areSameProjectDirsSync(record.cwd, options.projectDir)))
			continue;
		runs.push(record);
	}
	runs.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || a.runId.localeCompare(b.runId));
	return { ok: true, runs, diagnostics };
}

/** Bounded, symlink-safe, read-only reader for a single `<agentDir>/pi-bots/handoffs/<id>.json`. */
export function readHandoffLedgerEntry(
	agentDir: string | undefined,
	handoffId: string,
	options: ReadHandoffEntryOptions = {},
): HandoffEntryReadResult {
	const maxBytes = options.maxBytes ?? MAX_HANDOFF_LEDGER_BYTES;
	const diagnostics: StoreReadDiagnostic[] = [];
	const safeId = handoffId.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
	if (!safeId) return { ok: true, diagnostics };
	const dirRes = resolveHandoffsDir(agentDir, maxBytes, diagnostics);
	if (!dirRes.ok) return { ok: false, diagnostics };
	if (dirRes.missing) return { ok: true, diagnostics };
	const read = readJsonBoundedSync(join(dirRes.handoffsDir, `${safeId}.json`), maxBytes, diagnostics);
	if (!read.ok) return { ok: false, diagnostics };
	if (read.missing) return { ok: true, diagnostics };
	const raw = asRec(read.value);
	if (!raw) {
		pushDiag(
			diagnostics,
			"read_failed",
			join(dirRes.handoffsDir, `${safeId}.json`),
			maxBytes,
			"Invalid handoff JSON",
		);
		return { ok: false, diagnostics };
	}
	if (options.includeIsolated !== true && isMarkedIsolated(raw)) {
		return { ok: true, isolated: true, diagnostics };
	}
	if (options.expectedRunId && raw.runId !== options.expectedRunId) {
		return { ok: true, diagnostics };
	}
	const handoff = normalizeHandoffRecord(raw);
	return { ok: true, ...(handoff ? { handoff } : {}), diagnostics };
}

function isSafeHandoffFile(candidate: string, handoffsDir: string): boolean {
	try {
		const st = lstatSync(candidate, { throwIfNoEntry: false });
		return Boolean(
			st && !st.isSymbolicLink() && st.isFile() && isPathWithin(realpathSync(candidate), handoffsDir),
		);
	} catch {
		return false;
	}
}

function listHandoffFilesSafe(
	handoffsDir: string,
	maxBytes: number,
	diagnostics: StoreReadDiagnostic[],
): string[] | null {
	try {
		return readdirSync(handoffsDir)
			.filter((name) => name.endsWith(".json") && !name.startsWith(".tmp-"))
			.sort();
	} catch (error) {
		pushDiag(diagnostics, "read_failed", handoffsDir, maxBytes, String(error));
		return null;
	}
}

/** Bounded, symlink-safe, read-only listing of `<agentDir>/pi-bots/handoffs/*.json`. */
export function readHandoffsLedger(
	agentDir?: string,
	options: ReadHandoffsLedgerOptions = {},
): HandoffsLedgerReadResult {
	const maxBytes = options.maxBytesPerFile ?? MAX_HANDOFF_LEDGER_BYTES;
	const diagnostics: StoreReadDiagnostic[] = [];
	const dirRes = resolveHandoffsDir(agentDir, maxBytes, diagnostics);
	if (!dirRes.ok) return { ok: false, handoffs: [], diagnostics };
	if (dirRes.missing) return { ok: true, handoffs: [], diagnostics };
	const files = listHandoffFilesSafe(dirRes.handoffsDir, maxBytes, diagnostics);
	if (!files) return { ok: false, handoffs: [], diagnostics };
	const handoffs: HandoffRecord[] = [];
	let ok = true;
	for (const file of files) {
		const candidate = join(dirRes.handoffsDir, file);
		if (!isSafeHandoffFile(candidate, dirRes.handoffsDir)) {
			ok = false;
			pushDiag(diagnostics, "unsafe_path", candidate, maxBytes, "Unsafe handoff file");
			continue;
		}
		const read = readJsonBoundedSync(candidate, maxBytes, diagnostics);
		if (!read.ok) {
			ok = false;
			continue;
		}
		if (read.missing) continue;
		const raw = asRec(read.value);
		if (!raw) {
			ok = false;
			pushDiag(diagnostics, "read_failed", candidate, maxBytes, "Invalid handoff JSON");
			continue;
		}
		if (options.includeIsolated !== true && isMarkedIsolated(raw)) continue;
		const record = normalizeHandoffRecord(raw);
		if (!record) continue;
		if (options.runId && record.runId !== options.runId) continue;
		if (options.botId && record.botId !== options.botId) continue;
		if (options.isReview !== undefined && record.isReview !== options.isReview) continue;
		handoffs.push(record);
	}
	handoffs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
	return { ok, handoffs, diagnostics };
}

function isMessageEnvelope(raw: Rec): raw is Rec & BotMessageEnvelope {
	return (
		raw.version === 2 &&
		typeof raw.id === "string" &&
		typeof raw.kind === "string" &&
		typeof raw.from === "string" &&
		typeof raw.to === "string" &&
		typeof raw.summary === "string"
	);
}

/** Bounded, symlink-safe, read-only reader for `<agentDir>/pi-bots/messages.json`. */
export function readMessagesLedger(
	agentDir?: string,
	options: ReadMessagesLedgerOptions = {},
): MessagesLedgerReadResult {
	const maxBytes = options.maxBytes ?? MAX_MESSAGES_LEDGER_BYTES;
	const diagnostics: StoreReadDiagnostic[] = [];
	const dirRes = resolveExistingStoreDir(agentDir, maxBytes, diagnostics);
	if (!dirRes.ok) return { ok: false, messages: [], diagnostics };
	if (dirRes.missing) return { ok: true, messages: [], diagnostics };
	const messagesPath = join(dirRes.storeDir, "messages.json");
	const read = readJsonBoundedSync(messagesPath, maxBytes, diagnostics);
	if (!read.ok) return { ok: false, messages: [], diagnostics };
	if (read.missing) return { ok: true, messages: [], diagnostics };
	const root = asRec(read.value);
	if (root?.v !== 2 || !Array.isArray(root.messages)) {
		pushDiag(diagnostics, "read_failed", messagesPath, maxBytes, "Invalid messages.json index structure");
		return { ok: false, messages: [], diagnostics };
	}
	const includeIsolated = options.includeIsolated === true;
	const messages: BotMessageEnvelope[] = [];
	for (const entry of root.messages) {
		const raw = asRec(entry);
		if (!raw || !isMessageEnvelope(raw)) continue;
		if (!includeIsolated && isMarkedIsolated(raw)) continue;
		if (options.kind && raw.kind !== options.kind) continue;
		if (options.from && raw.from !== options.from) continue;
		if (options.to && raw.to !== options.to) continue;
		if (options.runId && raw.runId !== options.runId) continue;
		if (options.handoffId && raw.handoffId !== options.handoffId) continue;
		messages.push(raw);
	}
	messages.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.id.localeCompare(b.id));
	return { ok: true, messages, diagnostics };
}

/** Combined bounded read-only snapshot of runs, handoffs, and messages ledgers. */
export function readBotRuntimeLedger(
	agentDir?: string,
	options: ReadBotRuntimeLedgerOptions = {},
): BotRuntimeLedgerResult {
	const empty = { ok: true, diagnostics: [] as StoreReadDiagnostic[] };
	const runsRes =
		options.includeRuns === false
			? { ...empty, runs: [] }
			: readRunsLedger(agentDir, {
					includeIsolated: options.includeIsolated,
					projectDir: options.projectDir,
					parentSessionId: options.parentSessionId,
				});
	const handoffsRes =
		options.includeHandoffs === false
			? { ...empty, handoffs: [] }
			: readHandoffsLedger(agentDir, { includeIsolated: options.includeIsolated });
	const messagesRes =
		options.includeMessages === false
			? { ...empty, messages: [] }
			: readMessagesLedger(agentDir, { includeIsolated: options.includeIsolated });
	return {
		ok: runsRes.ok && handoffsRes.ok && messagesRes.ok,
		runs: runsRes.runs,
		handoffs: handoffsRes.handoffs,
		messages: messagesRes.messages,
		diagnostics: [...runsRes.diagnostics, ...handoffsRes.diagnostics, ...messagesRes.diagnostics],
	};
}
