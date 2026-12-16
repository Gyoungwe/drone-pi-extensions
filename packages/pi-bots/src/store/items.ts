import { randomUUID } from "node:crypto";
import { getPiBotsPaths } from "../paths.js";
import type { ItemAsk, ItemComment, ItemRecord, ItemStatus } from "../types.js";
import { readJsonSafe, withIndexLock, writeFileAtomic } from "./atomic.js";

const VALID_ITEM_STATUSES = new Set<ItemStatus>(["in_progress", "waiting", "needs_you", "done", "cancelled"]);

interface ItemsIndexFile {
	v: 1;
	items: Record<string, ItemRecord>;
}

export interface ItemFilter {
	status?: ItemStatus;
	projectId?: string;
	includeClosed?: boolean;
}

export interface OpenItemInput {
	title: string;
	doneMeans: string;
	projectId?: string;
	description?: string;
	linkedSessions?: string[];
	linkedRuns?: string[];
}

export interface AskDraft {
	id?: string;
	question: string;
	options?: string[];
	recommended?: number;
}

export interface UpdateItemInput {
	id: string;
	expectedVersion: number;
	status?: ItemStatus;
	waitingOn?: string;
	asks?: AskDraft[];
	comment?: string;
	commentAuthor?: string;
	linkSession?: string;
	linkRun?: string;
	linkHandoff?: string;
	linkArtifact?: string;
}

export class VersionConflictError extends Error {
	readonly itemId: string;
	readonly expectedVersion: number;
	readonly actualVersion: number;

	constructor(itemId: string, expectedVersion: number, actualVersion: number) {
		super(`Version conflict for item "${itemId}": expected v${expectedVersion}, actual v${actualVersion}.`);
		this.name = "VersionConflictError";
		this.itemId = itemId;
		this.expectedVersion = expectedVersion;
		this.actualVersion = actualVersion;
	}
}

function readItemsIndex(agentDir?: string): ItemsIndexFile {
	const parsed = readJsonSafe<ItemsIndexFile>(getPiBotsPaths(agentDir).itemsFile);
	if (parsed === undefined) return { v: 1, items: {} };
	if (
		parsed?.v !== 1 ||
		!parsed.items ||
		typeof parsed.items !== "object" ||
		Array.isArray(parsed.items) ||
		Object.entries(parsed.items).some(([key, value]) => !key || value?.id !== key)
	)
		throw new Error("Invalid items index");
	return parsed;
}

function writeItemsIndex(index: ItemsIndexFile, agentDir?: string): void {
	writeFileAtomic(getPiBotsPaths(agentDir).itemsFile, `${JSON.stringify(index, null, 2)}\n`);
}

function dedupePush(list: string[], value: string | undefined): string[] {
	const trimmed = value?.trim();
	if (!trimmed) return list;
	return list.includes(trimmed) ? list : [...list, trimmed];
}

function normalizeStringList(values: string[] | undefined): string[] {
	if (!values) return [];
	const out: string[] = [];
	for (const val of values) {
		const trimmed = val.trim();
		if (trimmed && !out.includes(trimmed)) out.push(trimmed);
	}
	return out;
}

function normalizeAsk(draft: AskDraft): ItemAsk {
	const question = draft.question.trim();
	if (!question) throw new Error("Item ask requires a non-empty question.");
	const options = draft.options ? normalizeStringList(draft.options) : undefined;
	const recommended =
		typeof draft.recommended === "number" && Number.isInteger(draft.recommended)
			? draft.recommended
			: undefined;
	return {
		id: draft.id?.trim() ? draft.id.trim() : `ask-${randomUUID().slice(0, 8)}`,
		question,
		...(options && options.length > 0 ? { options } : {}),
		...(recommended !== undefined ? { recommended } : {}),
	};
}

export function readItem(id: string, agentDir?: string): ItemRecord | undefined {
	const items = readItemsIndex(agentDir).items;
	return Object.hasOwn(items, id) ? items[id] : undefined;
}

export function readItems(filter?: ItemFilter, agentDir?: string): ItemRecord[] {
	const includeClosed =
		filter?.includeClosed === true || filter?.status === "done" || filter?.status === "cancelled";
	const all = Object.values(readItemsIndex(agentDir).items);
	return all
		.filter((item) => {
			if (!includeClosed && (item.status === "done" || item.status === "cancelled")) return false;
			if (filter?.status && item.status !== filter.status) return false;
			if (filter?.projectId && item.projectId !== filter.projectId) return false;
			return true;
		})
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function openItem(input: OpenItemInput, agentDir?: string): ItemRecord {
	return withIndexLock(getPiBotsPaths(agentDir).itemsFile, () => openItemLocked(input, agentDir));
}
function openItemLocked(input: OpenItemInput, agentDir?: string): ItemRecord {
	const title = input.title.trim();
	const doneMeans = input.doneMeans.trim();
	if (!title) throw new Error("item_open requires a non-empty title.");
	if (!doneMeans) throw new Error("item_open requires a non-empty doneMeans.");
	const now = new Date().toISOString();
	const record: ItemRecord = {
		id: `item-${randomUUID().slice(0, 8)}`,
		projectId: input.projectId?.trim() || "default",
		title,
		doneMeans,
		...(input.description?.trim() ? { description: input.description.trim() } : {}),
		status: "in_progress",
		asks: [],
		comments: [],
		linkedSessions: normalizeStringList(input.linkedSessions),
		linkedRuns: normalizeStringList(input.linkedRuns),
		linkedHandoffs: [],
		linkedArtifacts: [],
		version: 1,
		createdAt: now,
		updatedAt: now,
	};
	const index = readItemsIndex(agentDir);
	if (Object.hasOwn(index.items, record.id)) throw new Error("Duplicate ID");
	index.items[record.id] = record;
	writeItemsIndex(index, agentDir);
	return record;
}

function makeComment(text: string, author: string | undefined, createdAt: string): ItemComment {
	return { id: `cmt-${randomUUID().slice(0, 8)}`, author: author?.trim() || "bot", text, createdAt };
}

export function updateItem(input: UpdateItemInput, agentDir?: string): ItemRecord {
	return withIndexLock(getPiBotsPaths(agentDir).itemsFile, () => updateItemLocked(input, agentDir));
}
function updateItemLocked(input: UpdateItemInput, agentDir?: string): ItemRecord {
	const index = readItemsIndex(agentDir);
	const current = Object.hasOwn(index.items, input.id) ? index.items[input.id] : undefined;
	if (!current) throw new Error(`Item not found: ${input.id}`);
	if (current.version !== input.expectedVersion) {
		throw new VersionConflictError(input.id, input.expectedVersion, current.version);
	}
	if (input.status !== undefined && !VALID_ITEM_STATUSES.has(input.status)) {
		throw new Error(`Invalid item status: ${String(input.status)}`);
	}
	const now = new Date().toISOString();
	const nextStatus = input.status ?? current.status;
	const nextAsks = input.asks ? [...current.asks, ...input.asks.map(normalizeAsk)] : current.asks;
	const nextComments = input.comment?.trim()
		? [...current.comments, makeComment(input.comment.trim(), input.commentAuthor, now)]
		: current.comments;
	const nextWaitingOn =
		input.waitingOn !== undefined
			? input.waitingOn.trim() || undefined
			: nextStatus === "waiting"
				? current.waitingOn
				: undefined;
	const updated: ItemRecord = {
		...current,
		status: nextStatus,
		asks: nextAsks,
		comments: nextComments,
		linkedSessions: dedupePush(current.linkedSessions, input.linkSession),
		linkedRuns: dedupePush(current.linkedRuns, input.linkRun),
		linkedHandoffs: dedupePush(current.linkedHandoffs, input.linkHandoff),
		linkedArtifacts: dedupePush(current.linkedArtifacts, input.linkArtifact),
		version: current.version + 1,
		updatedAt: now,
	};
	if (nextWaitingOn) updated.waitingOn = nextWaitingOn;
	else delete updated.waitingOn;
	index.items[updated.id] = updated;
	writeItemsIndex(index, agentDir);
	return updated;
}

export function noteItem(
	input: { id: string; text: string; author?: string },
	agentDir?: string,
): ItemRecord {
	return withIndexLock(getPiBotsPaths(agentDir).itemsFile, () => {
		const text = input.text.trim();
		if (!text) throw new Error("item_note requires non-empty text.");
		const index = readItemsIndex(agentDir);
		const current = Object.hasOwn(index.items, input.id) ? index.items[input.id] : undefined;
		if (!current) throw new Error(`Item not found: ${input.id}`);
		const now = new Date().toISOString();
		const updated: ItemRecord = {
			...current,
			comments: [...current.comments, makeComment(text, input.author, now)],
			version: current.version + 1,
			updatedAt: now,
		};
		index.items[updated.id] = updated;
		writeItemsIndex(index, agentDir);
		return updated;
	});
}

export function closeItem(
	input: { id: string; expectedVersion: number; outcome: "done" | "cancelled"; reason?: string },
	agentDir?: string,
): ItemRecord {
	if (input.outcome !== "done" && input.outcome !== "cancelled") {
		throw new Error('item_close outcome must be "done" or "cancelled".');
	}
	return updateItem(
		{
			id: input.id,
			expectedVersion: input.expectedVersion,
			status: input.outcome,
			...(input.reason?.trim() ? { comment: input.reason.trim(), commentAuthor: "close" } : {}),
		},
		agentDir,
	);
}

export function answerItemAsk(
	input: { id: string; answerInput: string; askId?: string; author?: string },
	agentDir?: string,
): { item: ItemRecord; ask: ItemAsk } {
	return withIndexLock(getPiBotsPaths(agentDir).itemsFile, () => {
		const rawAnswer = input.answerInput.trim();
		if (!rawAnswer) throw new Error("Answer text or option index is required.");
		const index = readItemsIndex(agentDir);
		const current = Object.hasOwn(index.items, input.id) ? index.items[input.id] : undefined;
		if (!current) throw new Error(`Item not found: ${input.id}`);
		const targetAsk = input.askId
			? current.asks.find((a) => a.id === input.askId)
			: current.asks.find((a) => !a.answer);
		if (!targetAsk) throw new Error(`Item "${input.id}" has no unanswered asks.`);

		let resolvedAnswer = rawAnswer;
		if (/^\d+$/u.test(rawAnswer) && targetAsk.options && targetAsk.options.length > 0) {
			const idx = Number.parseInt(rawAnswer, 10);
			if (idx >= 1 && idx <= targetAsk.options.length) resolvedAnswer = targetAsk.options[idx - 1];
		}
		const now = new Date().toISOString();
		const updatedAsk: ItemAsk = { ...targetAsk, answer: resolvedAnswer, answeredAt: now };
		const nextAsks = current.asks.map((a) => (a.id === targetAsk.id ? updatedAsk : a));
		const hasOpenAsks = nextAsks.some((a) => !a.answer);
		const updated: ItemRecord = {
			...current,
			status: current.status === "needs_you" && !hasOpenAsks ? "in_progress" : current.status,
			asks: nextAsks,
			comments: [
				...current.comments,
				makeComment(`Answered [${targetAsk.id}]: ${resolvedAnswer}`, input.author ?? "user", now),
			],
			version: current.version + 1,
			updatedAt: now,
		};
		index.items[updated.id] = updated;
		writeItemsIndex(index, agentDir);
		return { item: updated, ask: updatedAsk };
	});
}

export function recordSupervisorAskToItem(
	input: {
		itemId?: string;
		projectId?: string;
		sessionId?: string;
		runId?: string;
		botId?: string;
		question: string;
		options?: string[];
	},
	agentDir?: string,
): ItemRecord {
	return withIndexLock(getPiBotsPaths(agentDir).itemsFile, () => {
		const existing = input.itemId
			? readItem(input.itemId, agentDir)
			: readItems({ includeClosed: false }, agentDir).find(
					(item) =>
						(input.runId && item.linkedRuns.includes(input.runId)) ||
						(input.sessionId && item.linkedSessions.includes(input.sessionId)),
				);
		if (existing) {
			return updateItemLocked(
				{
					id: existing.id,
					expectedVersion: existing.version,
					status: "needs_you",
					asks: [{ question: input.question, ...(input.options?.length ? { options: input.options } : {}) }],
					...(input.sessionId ? { linkSession: input.sessionId } : {}),
					...(input.runId ? { linkRun: input.runId } : {}),
				},
				agentDir,
			);
		}
		const created = openItemLocked(
			{
				title: `[${input.botId ?? "bot"}] Decision needed`,
				doneMeans: "Resolve supervisor question and resume bot work.",
				...(input.projectId ? { projectId: input.projectId } : {}),
				...(input.sessionId ? { linkedSessions: [input.sessionId] } : {}),
				...(input.runId ? { linkedRuns: [input.runId] } : {}),
			},
			agentDir,
		);
		return updateItemLocked(
			{
				id: created.id,
				expectedVersion: created.version,
				status: "needs_you",
				asks: [{ question: input.question, ...(input.options?.length ? { options: input.options } : {}) }],
			},
			agentDir,
		);
	});
}
export function closeOrDeleteItem(
	itemId: string,
	agentDir?: string,
): { found: boolean; item: ItemRecord | null } {
	return withIndexLock(getPiBotsPaths(agentDir).itemsFile, () => {
		const index = readItemsIndex(agentDir);
		if (!Object.hasOwn(index.items, itemId)) return { found: false, item: null };
		const item = index.items[itemId];
		if (item.status === "done" || item.status === "cancelled") {
			delete index.items[itemId];
			writeItemsIndex(index, agentDir);
			return { found: true, item: null };
		}
		return {
			found: true,
			item: updateItemLocked({ id: itemId, expectedVersion: item.version, status: "cancelled" }, agentDir),
		};
	});
}
