import { randomUUID } from "node:crypto";
import { getPiBotsPaths } from "../paths.js";
import type { WaitEventTopic, WaitRecord, WaitStatus } from "../types.js";
import { readJsonSafe, withIndexLock, writeFileAtomic } from "./atomic.js";

export const VALID_WAIT_TOPICS: ReadonlySet<WaitEventTopic> = new Set<WaitEventTopic>([
	"compute.job_finished",
	"handoff.completed",
	"zotero.item_added",
	"knowledge.changed",
]);

interface WaitsIndexFile {
	v: 1;
	waits: Record<string, WaitRecord>;
}

export interface WaitFilter {
	status?: WaitStatus;
	botId?: string;
	itemId?: string;
	projectId?: string;
	projectDir?: string;
	eventTopic?: WaitEventTopic;
}

export interface CreateWaitInput {
	botId: string;
	prompt: string;
	itemId?: string;
	projectId?: string;
	projectDir?: string;
	eventTopic?: WaitEventTopic;
	matchFilter?: Record<string, string>;
	deadlineAt?: string;
}

function readWaitsIndex(agentDir?: string): WaitsIndexFile {
	const parsed = readJsonSafe<WaitsIndexFile>(getPiBotsPaths(agentDir).waitsFile);
	if (parsed === undefined) return { v: 1, waits: {} };
	if (
		parsed?.v !== 1 ||
		!parsed.waits ||
		typeof parsed.waits !== "object" ||
		Array.isArray(parsed.waits) ||
		Object.entries(parsed.waits).some(([key, value]) => !key || value?.id !== key)
	)
		throw new Error("Invalid waits index");
	return parsed;
}

function writeWaitsIndex(index: WaitsIndexFile, agentDir?: string): void {
	writeFileAtomic(getPiBotsPaths(agentDir).waitsFile, `${JSON.stringify(index, null, 2)}\n`);
}

function normalizeMatchFilter(raw: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const out: Record<string, string> = {};
	for (const [key, val] of Object.entries(raw)) {
		const trimmedKey = key.trim();
		if (!trimmedKey || val === undefined || val === null) continue;
		out[trimmedKey] = String(val);
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function isWaitEventTopic(value: unknown): value is WaitEventTopic {
	return typeof value === "string" && VALID_WAIT_TOPICS.has(value as WaitEventTopic);
}

export function matchWaitFilter(wait: WaitRecord, payload: Record<string, unknown>): boolean {
	if (!wait.matchFilter) return true;
	for (const [key, expected] of Object.entries(wait.matchFilter)) {
		const actual = payload[key];
		if (actual === undefined || actual === null) return false;
		if (String(actual) !== expected) return false;
	}
	return true;
}

export function readWait(id: string, agentDir?: string): WaitRecord | undefined {
	const waits = readWaitsIndex(agentDir).waits;
	return Object.hasOwn(waits, id) ? waits[id] : undefined;
}

export function readWaits(filter?: WaitFilter, agentDir?: string): WaitRecord[] {
	const all = Object.values(readWaitsIndex(agentDir).waits);
	return all
		.filter((wait) => {
			if (filter?.status && wait.status !== filter.status) return false;
			if (filter?.botId && wait.botId !== filter.botId) return false;
			if (filter?.itemId && wait.itemId !== filter.itemId) return false;
			if (filter?.projectId && wait.projectId !== filter.projectId) return false;
			if (filter?.projectDir && wait.projectDir !== filter.projectDir) return false;
			if (filter?.eventTopic && wait.eventTopic !== filter.eventTopic) return false;
			return true;
		})
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function listArmedWaits(agentDir?: string): WaitRecord[] {
	return readWaits({ status: "armed" }, agentDir);
}

export function createWait(input: CreateWaitInput, agentDir?: string): WaitRecord {
	return withIndexLock(getPiBotsPaths(agentDir).waitsFile, () => {
		const botId = input.botId.trim();
		const prompt = input.prompt.trim();
		if (!botId) throw new Error("bot_wait create requires a non-empty botId.");
		if (!prompt) throw new Error("bot_wait create requires a non-empty prompt.");
		if (!input.eventTopic && !input.deadlineAt) {
			throw new Error("bot_wait create requires at least one of eventTopic or deadlineAt.");
		}
		if (input.eventTopic !== undefined && !isWaitEventTopic(input.eventTopic)) {
			throw new Error(`Invalid wait eventTopic: ${String(input.eventTopic)}`);
		}
		if (input.deadlineAt !== undefined && Number.isNaN(Date.parse(input.deadlineAt))) {
			throw new Error(`Invalid wait deadlineAt timestamp: ${input.deadlineAt}`);
		}
		const matchFilter = normalizeMatchFilter(input.matchFilter);
		const record: WaitRecord = {
			id: `wait-${randomUUID().slice(0, 8)}`,
			...(input.itemId?.trim() ? { itemId: input.itemId.trim() } : {}),
			botId,
			...(input.projectId?.trim() ? { projectId: input.projectId.trim() } : {}),
			...(input.projectDir?.trim() ? { projectDir: input.projectDir.trim() } : {}),
			...(input.eventTopic ? { eventTopic: input.eventTopic } : {}),
			...(matchFilter ? { matchFilter } : {}),
			...(input.deadlineAt?.trim() ? { deadlineAt: input.deadlineAt.trim() } : {}),
			prompt,
			once: true,
			status: "armed",
			createdAt: new Date().toISOString(),
		};
		const index = readWaitsIndex(agentDir);
		if (Object.hasOwn(index.waits, record.id)) throw new Error("Duplicate ID");
		index.waits[record.id] = record;
		writeWaitsIndex(index, agentDir);
		return record;
	});
}

export function cancelWait(id: string, agentDir?: string): WaitRecord {
	return withIndexLock(getPiBotsPaths(agentDir).waitsFile, () => {
		const index = readWaitsIndex(agentDir);
		const current = Object.hasOwn(index.waits, id) ? index.waits[id] : undefined;
		if (!current) throw new Error(`Wait not found: ${id}`);
		if (current.status !== "armed") {
			throw new Error(`Wait "${id}" cannot be cancelled (status is "${current.status}").`);
		}
		const updated: WaitRecord = { ...current, status: "cancelled" };
		index.waits[id] = updated;
		writeWaitsIndex(index, agentDir);
		return updated;
	});
}

/**
 * Atomically transitions an armed one-shot wait to "fired".
 * Returns `{ fired: false }` if the wait is missing or already settled,
 * guaranteeing that a one-shot wait never fires more than once.
 */
export function markWaitFired(
	id: string,
	reason: string,
	agentDir?: string,
): { fired: boolean; wait?: WaitRecord } {
	return withIndexLock(getPiBotsPaths(agentDir).waitsFile, () => {
		const index = readWaitsIndex(agentDir);
		const current = Object.hasOwn(index.waits, id) ? index.waits[id] : undefined;
		if (current?.status !== "armed") {
			return { fired: false, wait: current };
		}
		const updated: WaitRecord = {
			...current,
			status: "fired",
			firedAt: new Date().toISOString(),
			firedReason: reason,
		};
		index.waits[id] = updated;
		writeWaitsIndex(index, agentDir);
		return { fired: true, wait: updated };
	});
}
export function cancelArmedWaitsForItem(itemId: string, agentDir?: string): string[] {
	return withIndexLock(getPiBotsPaths(agentDir).waitsFile, () => {
		const index = readWaitsIndex(agentDir);
		const ids: string[] = [];
		for (const wait of Object.values(index.waits)) {
			if (wait.itemId === itemId && wait.status === "armed") {
				wait.status = "cancelled";
				ids.push(wait.id);
			}
		}
		if (ids.length) writeWaitsIndex(index, agentDir);
		return ids;
	});
}

export function fireWaitNow(waitId: string, reason?: string, agentDir?: string): WaitRecord | null {
	const result = markWaitFired(waitId, reason ?? "manual-trigger", agentDir);
	if (!result.wait) return null;
	if (!result.fired) throw new Error(`wait-not-armed: ${waitId} is ${result.wait.status}`);
	return result.wait;
}
