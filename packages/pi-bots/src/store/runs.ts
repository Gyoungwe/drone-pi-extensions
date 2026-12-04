import { getPiBotsPaths } from "../paths.js";
import type { RunRecord } from "../types.js";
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
	return parsed;
}

export function upsertRunRecord(record: RunRecord, agentDir?: string): void {
	const index = readRunsIndex(agentDir);
	index.runs[record.runId] = record;
	writeFileAtomic(getPiBotsPaths(agentDir).runsFile, `${JSON.stringify(index, null, 2)}\n`);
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
