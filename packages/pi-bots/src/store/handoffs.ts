import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { getPiBotsPaths } from "../paths.js";
import type { CandidateStatus, HandoffRecord, HandoffRecordInput } from "../types.js";
import { normalizeHandoffRecord, serializeHandoffRecord } from "../types-receipt.js";
import { readJsonSafe, sha256File, withIndexLock, writeFileAtomic } from "./atomic.js";

export interface HandoffFilter {
	runId?: string;
	rootRunId?: string;
	botId?: string;
	isReview?: boolean;
	filePath?: string;
}

function handoffPath(id: string, agentDir?: string): string {
	const safeId = id.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
	return join(getPiBotsPaths(agentDir).handoffsDir, `${safeId}.json`);
}

export function saveHandoff(record: HandoffRecordInput, agentDir?: string): string {
	return withIndexLock(handoffPath(record.id, agentDir), () => {
		return writeHandoff(record, agentDir);
	});
}
function writeHandoff(record: HandoffRecordInput, agentDir?: string): string {
	const source = record.v === 2 && record.signatureVersion === 1 ? serializeHandoffRecord(record) : record;
	const normalized = normalizeHandoffRecord(source);
	if (!normalized) throw new Error(`Invalid handoff record: ${record.id}`);
	const filePath = handoffPath(record.id, agentDir);
	writeFileAtomic(filePath, `${JSON.stringify(serializeHandoffRecord(normalized), null, 2)}\n`);
	return filePath;
}

export function deleteHandoff(id: string, agentDir?: string): void {
	withIndexLock(handoffPath(id, agentDir), () => {
		try {
			unlinkSync(handoffPath(id, agentDir));
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
			throw error;
		}
	});
}

export function readHandoff(id: string, agentDir?: string): HandoffRecord | undefined {
	return normalizeHandoffRecord(readJsonSafe<unknown>(handoffPath(id, agentDir)));
}

export function listHandoffs(filter?: HandoffFilter, agentDir?: string): HandoffRecord[] {
	const dir = getPiBotsPaths(agentDir).handoffsDir;
	if (!existsSync(dir)) return [];
	const files = readdirSync(dir)
		.filter((name) => name.endsWith(".json") && !name.startsWith(".tmp-"))
		.sort();
	const records: HandoffRecord[] = [];
	const targetFile = filter?.filePath ? resolve(filter.filePath) : undefined;
	for (const file of files) {
		const record = normalizeHandoffRecord(readJsonSafe<unknown>(join(dir, file)));
		if (!record) continue;
		if (filter?.runId && record.runId !== filter.runId) continue;
		if (filter?.rootRunId && record.rootRunId !== filter.rootRunId) continue;
		if (filter?.botId && record.botId !== filter.botId) continue;
		if (filter?.isReview !== undefined && record.isReview !== filter.isReview) continue;
		if (targetFile) {
			const matchesFile = record.reviewedFiles.some((entry) => resolve(entry.path) === targetFile);
			if (!matchesFile) continue;
		}
		records.push(record);
	}
	return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function findLatestReviewHandoff(
	query: { filePath?: string; runId?: string },
	agentDir?: string,
): HandoffRecord | undefined {
	const matches = listHandoffs(
		{
			isReview: true,
			...(query.filePath ? { filePath: query.filePath } : {}),
			...(query.runId ? { runId: query.runId } : {}),
		},
		agentDir,
	);
	return matches[0];
}

export function verifyHandoffFiles(record: HandoffRecord): {
	filesUnchanged: boolean;
	changedFiles: string[];
} {
	if (record.reviewedFiles.length === 0) {
		return { filesUnchanged: false, changedFiles: [] };
	}
	const changedFiles: string[] = [];
	for (const entry of record.reviewedFiles) {
		const current = sha256File(entry.path);
		if (!current || current !== entry.sha256) {
			changedFiles.push(entry.path);
		}
	}
	return { filesUnchanged: changedFiles.length === 0, changedFiles };
}

export function recordCandidateDecision(
	handoffId: string,
	candidateId: string,
	status: CandidateStatus,
	decisionNote: string | undefined,
	agentDir?: string,
): HandoffRecord {
	return withIndexLock(handoffPath(handoffId, agentDir), () => {
		const record = readHandoff(handoffId, agentDir);
		if (!record) throw new Error(`Handoff not found: ${handoffId}`);
		const updated: HandoffRecord = {
			...record,
			candidates: record.candidates.map((candidate) =>
				candidate.id === candidateId
					? { ...candidate, status, ...(decisionNote ? { decisionNote } : {}) }
					: candidate,
			),
		};
		writeHandoff(updated, agentDir);
		return updated;
	});
}
