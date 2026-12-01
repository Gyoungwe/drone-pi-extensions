import { randomUUID } from "node:crypto";
import { relocate, type TidyMove } from "./kb-tidy-catalog.js";
import type { StoredPlanIndex, TidyStore } from "./kb-tidy-store.js";
import { applyEdits, sha256 } from "./kb-tidy-text.js";
import { onlyLinkSpans } from "./kb-tidy-verify.js";

/** The granted Vault as the host exposes it; every write carries the hash it expects to replace. */
export interface TidyVaultPorts {
	read(path: string): Promise<{ bytes: Uint8Array; sha256: string; mtimeMs: number } | null>;
	write(path: string, text: string, expectedHash: string): Promise<void>;
	ensureDirectory(path: string): Promise<void>;
	/** `null` when the host has no `files.moveBatch`: moves then stay suggestions. */
	moveBatch: ((moves: Array<{ from: string; to: string }>) => Promise<HostMoveResult>) | null;
	undoMoveBatch: ((batchId: string) => Promise<HostMoveResult>) | null;
}
export interface HostMoveResult {
	batchId: string;
	completed: boolean;
	items: Array<{ from: string; to: string; status: string; reason?: string }>;
}

export const TIDY_BATCH_LIMIT = 50;
/** Files changed this recently are probably still being synced; they wait unless included explicitly. */
export const RECENT_EDIT_MS = 5 * 60 * 1000;

export type TidyItemStatus = "applied" | "skipped" | "failed" | "deferred" | "undone";
export interface TidyBatchItem {
	path: string;
	status: TidyItemStatus;
	reason?: string;
	beforeHash: string;
	afterHash: string;
}
export interface TidyBatch {
	id: string;
	kind: "text" | "move";
	planId: string;
	project: string | null;
	createdAt: number;
	items: TidyBatchItem[];
	hostBatchId?: string;
	moves?: HostMoveResult["items"];
	/** A link batch: the move batch whose links it follows; the two are undone together. */
	afterMove?: string;
	/** A move batch: when it was undone together with its link batches. */
	undoneAt?: number;
}
export interface Progress {
	/** Key (`f<n>` or `r<n>`) → final status of that planned file. */
	done: Record<string, string>;
	/** Move indexes the host actually moved, once the move batch ran. */
	moved?: number[];
	/** The plugin's move batch ID, which the link batches after it name. */
	moveBatch?: string;
}
interface Work {
	key: string;
	path: string;
	beforeHash: string;
	after: string;
}
export interface TidyApplyInput {
	planId: string;
	exclude?: string[];
	includeRecent?: boolean;
	limit?: number;
}

interface Context {
	store: TidyStore;
	vault: TidyVaultPorts;
	now: () => number;
}

const progressOf = async (store: TidyStore, id: string) =>
	(await store.read<Progress>(`progress/${id}`)) ?? { done: {} };

/** The next planned text rewrites; once the moves ran, the link edits whose moves all happened. */
async function pending(
	store: TidyStore,
	index: StoredPlanIndex,
	progress: Progress,
	input: TidyApplyInput,
	limit: number,
) {
	const excluded = new Set(input.exclude ?? []);
	const open = (key: string, path: string) => {
		// An excluded file stays out of this plan for good, so the moves are not blocked by it.
		if (!progress.done[key] && excluded.has(path)) progress.done[key] = "excluded";
		return !progress.done[key] || (progress.done[key] === "deferred" && input.includeRecent === true);
	};
	const work: Work[] = [];
	for (const [position, file] of index.files.entries()) {
		if (work.length >= limit) break;
		if (!open(`f${position}`, file.path)) continue;
		const change = await store.change(input.planId, position);
		if (!change) throw new Error(`Missing staged tidy file ${position}`);
		work.push({ key: `f${position}`, path: file.path, beforeHash: file.beforeHash, after: change.after });
	}
	if (work.length > 0 || !progress.moved) return work;
	const moved = new Set(progress.moved);
	for (const [position, summary] of index.relinks.entries()) {
		if (work.length >= limit) break;
		if (!open(`r${position}`, summary.path)) continue;
		const relink = await store.relink(input.planId, position);
		if (!relink) throw new Error(`Missing staged tidy relink ${position}`);
		const edits = relink.edits.filter((edit) => edit.moves.every((move) => moved.has(move)));
		const source = relocate(relink.path, index.moveList);
		const path = source.moves.every((move) => moved.has(move)) ? source.path : relink.path;
		if (edits.length === 0) {
			progress.done[`r${position}`] = "skipped";
			continue;
		}
		const after = applyEdits(relink.base, edits);
		if (onlyLinkSpans(relink.base, after, edits)) progress.done[`r${position}`] = "skipped";
		else work.push({ key: `r${position}`, path, beforeHash: relink.baseHash, after });
	}
	return work;
}

/** Sorts the batch into files to write now and files listed as skipped or deferred. */
async function check(context: Context, work: Work[], input: TidyApplyInput, batch: TidyBatch) {
	const ready: Array<Work & { original: string }> = [];
	for (const item of work) {
		const record = (status: TidyItemStatus, reason: string) =>
			batch.items.push({
				path: item.path,
				status,
				beforeHash: item.beforeHash,
				afterHash: sha256(item.after),
				reason,
			});
		const current = await context.vault.read(item.path);
		if (!current) record("skipped", "missing");
		else if (current.sha256 !== item.beforeHash) record("skipped", "changed-since-plan");
		else if (!input.includeRecent && context.now() - current.mtimeMs < RECENT_EDIT_MS)
			record("deferred", "recently-modified");
		else ready.push({ ...item, original: Buffer.from(current.bytes).toString("base64") });
	}
	return ready;
}

async function writeOne(vault: TidyVaultPorts, item: Work): Promise<TidyBatchItem> {
	const afterHash = sha256(item.after);
	const base = { path: item.path, beforeHash: item.beforeHash, afterHash };
	try {
		await vault.write(item.path, item.after, item.beforeHash);
	} catch (error) {
		return { ...base, status: "skipped", reason: `write-refused: ${(error as Error).message}` };
	}
	const back = await vault.read(item.path);
	return back?.sha256 === afterHash
		? { ...base, status: "applied" }
		: { ...base, status: "failed", reason: "readback-mismatch" };
}

/** Checks every file, backs up the originals, then writes; nothing is written before its backup is stored. */
async function applyBatch(context: Context, input: TidyApplyInput, project: string | null) {
	const { store } = context;
	const index = await store.planIndex(input.planId, project);
	const progress = await progressOf(store, input.planId);
	const limit = Math.max(1, Math.min(TIDY_BATCH_LIMIT, Math.floor(input.limit ?? TIDY_BATCH_LIMIT)));
	const work = await pending(store, index, progress, input, limit);
	const batch: TidyBatch = {
		id: randomUUID(),
		kind: "text",
		planId: input.planId,
		project,
		createdAt: context.now(),
		items: [],
		...(progress.moveBatch && work.some((item) => item.key.startsWith("r"))
			? { afterMove: progress.moveBatch }
			: {}),
	};
	const ready = await check(context, work, input, batch);
	await store.write(
		`backups/${batch.id}`,
		Object.fromEntries(ready.map((item) => [item.path, item.original])),
	);
	for (const item of ready) batch.items.push(await writeOne(context.vault, item));
	const keys = new Map(work.map((item) => [item.path, item.key]));
	for (const item of batch.items) progress.done[keys.get(item.path) ?? item.path] = item.status;
	await store.write(`progress/${input.planId}`, progress);
	await store.write(`batches/${batch.id}`, batch);
	const remainingFiles = index.files.filter((_file, position) => !progress.done[`f${position}`]).length;
	const remainingRelinks = progress.moved
		? index.relinks.filter((_relink, position) => !progress.done[`r${position}`]).length
		: 0;
	const remaining = remainingFiles + remainingRelinks;
	const movesReady = remainingFiles === 0 && index.moveList.length > 0 && !progress.moved;
	return { batchId: batch.id, items: batch.items, remaining, movesReady };
}

/** One move list, one host confirmation; without `files.moveBatch` the list stays a suggestion. */
async function moveBatch(context: Context, planId: string, project: string | null) {
	const { store, vault } = context;
	const index = await store.planIndex(planId, project);
	const progress = await progressOf(store, planId);
	if (progress.moved) return { status: "already-moved" as const, moved: progress.moved };
	if (!vault.moveBatch) return { status: "suggested" as const, moves: index.moveList };
	if (index.files.some((_file, position) => !progress.done[`f${position}`]))
		throw new Error("Apply or exclude the planned text changes before moving files");
	const held = await heldMoves(context, index, planId);
	const order = index.moveList.flatMap((_move, position) => (held.has(position) ? [] : [position]));
	const heldList = [...held].map(([position, path]) => ({ ...index.moveList[position], note: path }));
	const submitted = order.flatMap((position) => index.moveList[position] ?? []);
	if (submitted.length === 0) return { status: "held" as const, held: heldList };
	const parents = new Set(submitted.map((move) => move.to.split("/").slice(0, -1).join("/")).filter(Boolean));
	for (const parent of [...parents].sort()) await vault.ensureDirectory(parent);
	const result = await vault.moveBatch(submitted.map(({ from, to }: TidyMove) => ({ from, to })));
	progress.moved = result.items.flatMap((item, position) => {
		const planned = order[position];
		return item.status === "moved" && planned !== undefined ? [planned] : [];
	});
	const id = randomUUID();
	const batch: TidyBatch = {
		id,
		kind: "move",
		planId,
		project,
		createdAt: context.now(),
		items: [],
		hostBatchId: result.batchId,
		moves: result.items,
	};
	progress.moveBatch = id;
	await store.write(`batches/${id}`, batch);
	await store.write(`progress/${planId}`, progress);
	return {
		status: "moved" as const,
		batchId: id,
		completed: result.completed,
		items: result.items,
		held: heldList,
	};
}

/**
 * Moves whose link edits no longer fit their note (its planned rewrite was excluded, skipped or
 * deferred, or the note changed since the plan): moving them would break that link, so they wait
 * for a new plan. Maps the move index to the first such note.
 */
async function heldMoves(context: Context, index: StoredPlanIndex, planId: string) {
	const held = new Map<number, string>();
	for (const position of index.relinks.keys()) {
		const relink = await context.store.relink(planId, position);
		if (!relink) throw new Error(`Missing staged tidy relink ${position}`);
		if ((await context.vault.read(relink.path))?.sha256 === relink.baseHash) continue;
		for (const move of relink.edits.flatMap((edit) => edit.moves))
			if (!held.has(move)) held.set(move, relink.path);
	}
	return held;
}

/** Applies and moves staged plans. Only host runtime operations call this, after the user confirms. */
export function createTidyApplier(store: TidyStore, vault: TidyVaultPorts, now: () => number = Date.now) {
	const context: Context = { store, vault, now };
	return {
		apply: (input: TidyApplyInput, project: string | null) => applyBatch(context, input, project),
		moves: (planId: string, project: string | null) => moveBatch(context, planId, project),
	};
}
