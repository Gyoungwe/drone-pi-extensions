import { getPiBotsPaths } from "../paths.js";
import type { RunRecord, RunState } from "../types.js";
import { readJsonSafe, writeFileAtomic } from "./atomic.js";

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
	if (parsed?.v !== 1 || !parsed.runs || typeof parsed.runs !== "object") {
		return { v: 1, runs: {} };
	}
	return {
		v: 1,
		runs: Object.fromEntries(Object.entries(parsed.runs).map(([id, run]) => [id, normalizeRunRecord(run)])),
	};
}

function normalizeRunRecord(value: RunRecord): RunRecord {
	const state: RunState =
		value.state ??
		(value.status === "aborted"
			? "cancelled"
			: value.status === "completed" || value.status === "failed"
				? "finished"
				: "running");
	return { ...value, state, revision: Number.isInteger(value.revision) ? value.revision : 0 };
}

export function upsertRunRecord(record: RunRecord, agentDir?: string): void {
	const index = readRunsIndex(agentDir);
	const current = index.runs[record.runId];
	if (current && record.revision < current.revision) return;
	index.runs[record.runId] = normalizeRunRecord(record);
	writeFileAtomic(getPiBotsPaths(agentDir).runsFile, `${JSON.stringify(index, null, 2)}\n`);
}

/** Atomically applies a record only when the caller still owns the observed revision. */
export function compareAndSetRunRecord(
	runId: string,
	expectedRevision: number,
	record: RunRecord,
	agentDir?: string,
): boolean {
	const index = readRunsIndex(agentDir);
	const current = index.runs[runId];
	if ((current?.revision ?? 0) !== expectedRevision || record.runId !== runId) return false;
	if (record.revision !== expectedRevision + 1) {
		throw new Error(`Run revision must advance from ${expectedRevision} to ${expectedRevision + 1}.`);
	}
	index.runs[runId] = normalizeRunRecord(record);
	writeFileAtomic(getPiBotsPaths(agentDir).runsFile, `${JSON.stringify(index, null, 2)}\n`);
	return true;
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
