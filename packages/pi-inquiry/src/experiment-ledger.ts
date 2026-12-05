import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

export const EXPERIMENT_LEDGER_REL_PATH = ".pi/drone/inquiry/experiment-ledger.jsonl";
export const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
export const MAX_LEDGER_ENTRIES = 10_000;
export const EXPERIMENT_OUTCOMES = ["positive", "negative", "inconclusive", "failed"] as const;
export type ExperimentOutcome = (typeof EXPERIMENT_OUTCOMES)[number];

export interface ExperimentLedgerEntry {
	readonly attemptId: string;
	readonly hypothesisId: string;
	readonly parentAttemptId?: string;
	readonly inputDatasetDigest: string;
	readonly parametersDiff?: Readonly<Record<string, unknown>> | string;
	readonly planSha256?: string;
	readonly keyMetrics?: Readonly<Record<string, number | string | boolean>>;
	readonly outcome: ExperimentOutcome;
	readonly negativeFindingNote?: string;
	readonly recordedAt: string;
}

export interface ExperimentLedgerSummary {
	readonly totalAttempts: number;
	readonly countsByOutcome: Readonly<Record<ExperimentOutcome, number>>;
	readonly verifiedPositives: readonly ExperimentLedgerEntry[];
	readonly doNotRerunNegatives: readonly ExperimentLedgerEntry[];
	readonly hypothesisBranches: Readonly<Record<string, readonly ExperimentLedgerEntry[]>>;
	readonly recoveryPrompt: string;
}

const OUTCOME_SET = new Set<string>(EXPERIMENT_OUTCOMES);
const SHA256_RE = /^[a-f0-9]{64}$/iu;

function readNonEmpty(value: unknown, label: string, maxLength = 256): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
	const trimmed = value.trim();
	if (trimmed.length > maxLength) throw new Error(`${label} exceeds ${maxLength} characters`);
	return trimmed;
}

function readOptionalText(value: unknown, label: string, maxLength = 1024): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	return readNonEmpty(value, label, maxLength);
}

function readKeyMetrics(value: unknown): Readonly<Record<string, number | string | boolean>> | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("keyMetrics must be an object");
	const out: Record<string, number | string | boolean> = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (typeof item === "number" && Number.isFinite(item)) out[key] = item;
		else if (typeof item === "string" || typeof item === "boolean") out[key] = item;
		else throw new Error(`keyMetrics.${key} must be a finite number, string, or boolean`);
	}
	return out;
}

function readParametersDiff(value: unknown): Readonly<Record<string, unknown>> | string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return value.trim() || undefined;
	if (value && typeof value === "object" && !Array.isArray(value))
		return value as Readonly<Record<string, unknown>>;
	throw new Error("parametersDiff must be an object or string");
}

/** Validate and normalize a single hypothesis-experiment attempt entry. */
export function normalizeExperimentLedgerEntry(
	raw: unknown,
	now = new Date().toISOString(),
): ExperimentLedgerEntry {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("Experiment ledger entry must be an object");
	const input = raw as Record<string, unknown>;
	const hypothesisId = readNonEmpty(input.hypothesisId, "hypothesisId", 128);
	const inputDatasetDigest = readNonEmpty(input.inputDatasetDigest, "inputDatasetDigest", 128);
	const outcome = readNonEmpty(input.outcome, "outcome", 32);
	if (!OUTCOME_SET.has(outcome)) throw new Error(`outcome must be one of: ${EXPERIMENT_OUTCOMES.join(", ")}`);
	const planSha256 = readOptionalText(input.planSha256, "planSha256", 64);
	if (planSha256 && !SHA256_RE.test(planSha256))
		throw new Error("planSha256 must be a valid 64-char SHA-256 hex digest");
	const recordedAt = readOptionalText(input.recordedAt, "recordedAt", 64) ?? now;
	if (Number.isNaN(Date.parse(recordedAt))) throw new Error("recordedAt must be a valid ISO timestamp");
	const attemptId =
		readOptionalText(input.attemptId, "attemptId", 128) ??
		`exp-${Date.parse(recordedAt).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const parentAttemptId = readOptionalText(input.parentAttemptId, "parentAttemptId", 128);
	const parametersDiff = readParametersDiff(input.parametersDiff);
	const keyMetrics = readKeyMetrics(input.keyMetrics);
	const negativeFindingNote = readOptionalText(input.negativeFindingNote, "negativeFindingNote", 2000);
	return {
		attemptId,
		hypothesisId,
		...(parentAttemptId ? { parentAttemptId } : {}),
		inputDatasetDigest,
		...(parametersDiff !== undefined ? { parametersDiff } : {}),
		...(planSha256 ? { planSha256: planSha256.toLowerCase() } : {}),
		...(keyMetrics ? { keyMetrics } : {}),
		outcome: outcome as ExperimentOutcome,
		...(negativeFindingNote ? { negativeFindingNote } : {}),
		recordedAt,
	};
}

export function resolveExperimentLedgerPath(cwd: string): string {
	return join(cwd, EXPERIMENT_LEDGER_REL_PATH);
}

async function resolveSafeReadPath(cwd: string, relPath: string): Promise<string | null> {
	const trustedCwd = await realpath(cwd);
	const segments = relPath.split("/").filter(Boolean);
	let cursor = trustedCwd;
	for (let i = 0; i < segments.length; i += 1) {
		cursor = join(cursor, segments[i] as string);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(cursor);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		if (info.isSymbolicLink()) throw new Error(`Refusing to read symlink in inquiry ledger path: ${cursor}`);
		const isLeaf = i === segments.length - 1;
		if (isLeaf) {
			if (!info.isFile()) throw new Error(`Experiment ledger path must be a regular file: ${cursor}`);
			if (info.size > MAX_LEDGER_BYTES)
				throw new Error(`Experiment ledger exceeds maximum size (${MAX_LEDGER_BYTES} bytes)`);
		} else if (!info.isDirectory()) {
			throw new Error(`Experiment ledger parent must be a directory: ${cursor}`);
		}
	}
	const realTarget = await realpath(cursor);
	const rel = relative(trustedCwd, realTarget);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error("Experiment ledger path escapes trusted workspace");
	}
	return realTarget;
}

/** Read-only loader for the workspace experiment ledger JSONL. Never creates directories or files. */
export async function readExperimentLedger(cwd: string): Promise<readonly ExperimentLedgerEntry[]> {
	const safePath = await resolveSafeReadPath(cwd, EXPERIMENT_LEDGER_REL_PATH);
	if (!safePath) return [];
	const raw = await readFile(safePath, "utf8");
	if (Buffer.byteLength(raw, "utf8") > MAX_LEDGER_BYTES) {
		throw new Error(`Experiment ledger exceeds maximum size (${MAX_LEDGER_BYTES} bytes)`);
	}
	const entries: ExperimentLedgerEntry[] = [];
	for (const line of raw.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (entries.length >= MAX_LEDGER_ENTRIES) {
			throw new Error(`Experiment ledger exceeds maximum record limit (${MAX_LEDGER_ENTRIES})`);
		}
		entries.push(normalizeExperimentLedgerEntry(JSON.parse(trimmed)));
	}
	return entries;
}

/** Build a compaction-resistant summary with verified positives and do-not-rerun negative findings. */
export function summarizeExperimentLedger(
	entries: readonly ExperimentLedgerEntry[],
	filter: { readonly hypothesisId?: string } = {},
): ExperimentLedgerSummary {
	const filtered = filter.hypothesisId
		? entries.filter((entry) => entry.hypothesisId === filter.hypothesisId)
		: entries;
	const counts: Record<ExperimentOutcome, number> = {
		positive: 0,
		negative: 0,
		inconclusive: 0,
		failed: 0,
	};
	const verifiedPositives: ExperimentLedgerEntry[] = [];
	const doNotRerunNegatives: ExperimentLedgerEntry[] = [];
	const branches: Record<string, ExperimentLedgerEntry[]> = {};
	for (const entry of filtered) {
		counts[entry.outcome] += 1;
		if (entry.outcome === "positive") verifiedPositives.push(entry);
		if (entry.outcome === "negative" || entry.outcome === "failed") doNotRerunNegatives.push(entry);
		const list = branches[entry.hypothesisId] ?? [];
		list.push(entry);
		branches[entry.hypothesisId] = list;
	}
	const lines = [
		`Experiment Ledger Recovery (${filtered.length} attempts: ${counts.positive} positive, ${counts.negative} negative, ${counts.inconclusive} inconclusive, ${counts.failed} failed)`,
	];
	if (verifiedPositives.length > 0) {
		lines.push("Verified positives:");
		for (const item of verifiedPositives) {
			const metrics = item.keyMetrics ? ` metrics=${JSON.stringify(item.keyMetrics)}` : "";
			lines.push(`- [${item.attemptId}] hyp=${item.hypothesisId}${metrics}`);
		}
	}
	if (doNotRerunNegatives.length > 0) {
		lines.push("Do-not-rerun negative/failed routes:");
		for (const item of doNotRerunNegatives) {
			const note = item.negativeFindingNote ? ` note=${item.negativeFindingNote}` : "";
			lines.push(`- [${item.attemptId}] (${item.outcome}) hyp=${item.hypothesisId}${note}`);
		}
	}
	return {
		totalAttempts: filtered.length,
		countsByOutcome: counts,
		verifiedPositives,
		doNotRerunNegatives,
		hypothesisBranches: branches,
		recoveryPrompt: lines.join("\n"),
	};
}
