import { getPiBotsPaths } from "../paths.js";
import type { RunRecord, RunState } from "../types.js";
import { mergeTaint } from "../types-envelope.js";
import { readJsonSafe, withIndexLock, writeFileAtomic } from "./atomic.js";

interface RunsIndexFile {
	v: 1;
	runs: Record<string, RunRecord>;
}

export interface RunFilter {
	rootRunId?: string;
	parentRunId?: string;
	botId?: string;
	status?: RunRecord["status"];
}

function readRunsIndex(agentDir?: string): RunsIndexFile {
	const parsed = readJsonSafe<RunsIndexFile>(getPiBotsPaths(agentDir).runsFile);
	if (parsed === undefined) return { v: 1, runs: {} };
	if (
		parsed?.v !== 1 ||
		!parsed.runs ||
		typeof parsed.runs !== "object" ||
		Array.isArray(parsed.runs) ||
		Object.entries(parsed.runs).some(([key, value]) => !key || value?.runId !== key)
	)
		throw new Error("Invalid runs index");
	return {
		v: 1,
		runs: Object.fromEntries(Object.entries(parsed.runs).map(([id, run]) => [id, normalizeRunRecord(run)])),
	};
}

function normalizeRunRecord(value: RunRecord): RunRecord {
	if (
		typeof value.runId !== "string" ||
		!value.runId ||
		(value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 0))
	)
		throw new Error("Invalid run identity or revision");
	const state: RunState =
		value.state ??
		(value.status === "aborted"
			? "cancelled"
			: value.status === "completed" || value.status === "failed"
				? "finished"
				: "running");
	const tokenUsage =
		typeof value.tokenUsage === "number" && Number.isFinite(value.tokenUsage) && value.tokenUsage >= 0
			? value.tokenUsage
			: 0;
	return { ...value, tokenUsage, state, revision: Number.isInteger(value.revision) ? value.revision : 0 };
}

function preserveMonotonicTaint(current: RunRecord | undefined, next: RunRecord): RunRecord {
	const merged = mergeTaint(current, next);
	if (!merged.tainted && merged.trustTier !== "curated_api") {
		const { tainted: _tainted, taintSources: _taintSources, trustTier: _trustTier, ...clean } = next;
		return clean;
	}
	return { ...next, ...merged };
}

function hasNewTaint(current: RunRecord, taint: ReturnType<typeof mergeTaint>): boolean {
	if (!taint.tainted && taint.trustTier !== "curated_api") return false;
	if (taint.tainted && !current.tainted) return true;
	if (taint.trustTier && taint.trustTier !== current.trustTier) return true;
	const existing = new Set(current.taintSources ?? []);
	return (taint.taintSources ?? []).some((source) => !existing.has(source));
}

function isMonotonicMetric(value: unknown, current: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value > (current ?? -1);
}

function mergeObservation(current: RunRecord, next: RunRecord): RunRecord | undefined {
	const {
		activitySeq,
		lastActivityAt,
		activeToolCall,
		stepCount,
		stalledSince,
		tokenUsage,
		effectiveTokenUsage,
		cacheReadTokens,
	} = next;
	let merged: RunRecord = { ...current };
	let changed = false;

	const taint = mergeTaint(current, next);
	if (hasNewTaint(current, taint)) {
		merged = { ...merged, ...taint };
		changed = true;
	}
	if (isMonotonicMetric(tokenUsage, current.tokenUsage)) {
		merged = { ...merged, tokenUsage };
		changed = true;
	}
	if (isMonotonicMetric(effectiveTokenUsage, current.effectiveTokenUsage)) {
		merged = { ...merged, effectiveTokenUsage };
		changed = true;
	}
	if (isMonotonicMetric(cacheReadTokens, current.cacheReadTokens)) {
		merged = { ...merged, cacheReadTokens };
		changed = true;
	}
	if (current.state === "running" && next.state === current.state) {
		const seqAdvanced =
			typeof activitySeq === "number" &&
			Number.isSafeInteger(activitySeq) &&
			activitySeq > (current.activitySeq ?? 0);
		if (seqAdvanced) {
			merged = { ...merged, activitySeq };
			changed = true;
		}
		const seqFresh = typeof activitySeq !== "number" || current.activitySeq === undefined || seqAdvanced;
		if (
			seqFresh &&
			lastActivityAt &&
			lastActivityAt >= (current.lastActivityAt ?? current.startedAt) &&
			Object.hasOwn(next, "activeToolCall") &&
			!stalledSince
		) {
			merged = {
				...merged,
				lastActivityAt,
				activeToolCall,
				stepCount: Math.max(stepCount ?? 0, current.stepCount ?? 0),
				stalledSince: undefined,
			};
			changed = true;
		} else if (
			seqFresh &&
			stalledSince &&
			!current.stalledSince &&
			!current.activeToolCall &&
			lastActivityAt === current.lastActivityAt
		) {
			merged = { ...merged, stalledSince };
			changed = true;
		}
	}
	return changed ? merged : undefined;
}

export function upsertRunRecord(record: RunRecord, agentDir?: string): void {
	writeRun(record, agentDir, mergeObservation);
}

export function writeRunRecord(record: RunRecord, agentDir?: string): void {
	writeRun(record, agentDir);
}

function writeRun(record: RunRecord, agentDir?: string, observe?: typeof mergeObservation): void {
	withIndexLock(getPiBotsPaths(agentDir).runsFile, () => {
		const index = readRunsIndex(agentDir);
		const current = Object.hasOwn(index.runs, record.runId) ? index.runs[record.runId] : undefined;
		const next = normalizeRunRecord(record);
		if (current && next.revision < current.revision) return;
		const accepted =
			current && next.revision === current.revision
				? observe?.(current, next)
				: preserveMonotonicTaint(current, next);
		if (!accepted) return;
		index.runs = { ...index.runs, [record.runId]: accepted };
		writeFileAtomic(getPiBotsPaths(agentDir).runsFile, `${JSON.stringify(index, null, 2)}\n`);
	});
}

/** Atomically applies a record only when the caller still owns the observed revision. */
export function compareAndSetRunRecord(
	runId: string,
	expectedRevision: number,
	record: RunRecord,
	agentDir?: string,
): boolean {
	return withIndexLock(getPiBotsPaths(agentDir).runsFile, () => {
		const index = readRunsIndex(agentDir);
		const current = Object.hasOwn(index.runs, runId) ? index.runs[runId] : undefined;
		if ((current?.revision ?? 0) !== expectedRevision || record.runId !== runId) return false;
		if (record.revision !== expectedRevision + 1) {
			throw new Error(`Run revision must advance from ${expectedRevision} to ${expectedRevision + 1}.`);
		}
		index.runs = { ...index.runs, [runId]: preserveMonotonicTaint(current, normalizeRunRecord(record)) };
		writeFileAtomic(getPiBotsPaths(agentDir).runsFile, `${JSON.stringify(index, null, 2)}\n`);
		return true;
	});
}

export function readRunRecord(runId: string, agentDir?: string): RunRecord | undefined {
	const runs = readRunsIndex(agentDir).runs;
	return Object.hasOwn(runs, runId) ? runs[runId] : undefined;
}

export function listRunRecords(filter?: RunFilter, agentDir?: string): RunRecord[] {
	const all = Object.values(readRunsIndex(agentDir).runs);
	return all
		.filter((run) => {
			if (filter?.rootRunId && run.rootRunId !== filter.rootRunId) return false;
			if (filter?.parentRunId && run.parentRunId !== filter.parentRunId) return false;
			if (filter?.botId && run.to !== filter.botId) return false;
			if (filter?.status && run.status !== filter.status) return false;
			return true;
		})
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
