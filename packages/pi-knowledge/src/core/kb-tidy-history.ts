import type { Progress, TidyBatch, TidyBatchItem, TidyVaultPorts } from "./kb-tidy-apply.js";
import type { TidyStore } from "./kb-tidy-store.js";

const BATCH_ID = /^[0-9a-f-]{36}$/u;

/** Applied batches newest first; every batch keeps its item statuses and the host's move batch ID. */
export async function tidyHistory(store: TidyStore, project: string | null): Promise<TidyBatch[]> {
	const out: TidyBatch[] = [];
	for (const id of await store.list("batches", ".0.json")) {
		const found = await store.read<TidyBatch>(`batches/${id}`);
		if (found && found.project === project) out.push(found);
	}
	return out.sort((a, b) => b.createdAt - a.createdAt);
}

interface History {
	store: TidyStore;
	vault: TidyVaultPorts;
	now: () => number;
}

/** One applied file ready to go back: its original text and the text the tidy wrote. */
interface Restorable {
	batch: TidyBatch;
	item: TidyBatchItem;
	original: string;
	written: string;
}

async function batchOf(history: History, id: string, project: string | null): Promise<TidyBatch> {
	if (!BATCH_ID.test(id)) throw new Error("Invalid tidy batch ID");
	const found = await history.store.read<TidyBatch>(`batches/${id}`);
	if (!found || found.project !== project) throw new Error("Unknown tidy batch for this project");
	return found;
}

/** The reason an applied file cannot go back, or what it goes back to. */
async function restorable(
	history: History,
	found: TidyBatch,
	item: TidyBatchItem,
): Promise<Restorable | string> {
	const originals = (await history.store.read<Record<string, string>>(`backups/${found.id}`)) ?? {};
	const current = await history.vault.read(item.path);
	const original = originals[item.path];
	if (!current || current.sha256 !== item.afterHash) return "changed-after-apply";
	if (original === undefined) return "backup-missing";
	const text = decodeUtf8(Buffer.from(original, "base64"));
	const written = decodeUtf8(current.bytes);
	if (text === null || written === null) return "original-not-utf8";
	return { batch: found, item, original: text, written };
}

/** Writes one file back (to its original) or forward (to the tidy's text) and checks the read-back. */
async function write(
	history: History,
	item: TidyBatchItem,
	text: string,
	back: boolean,
): Promise<string | null> {
	try {
		await history.vault.write(item.path, text, back ? item.afterHash : item.beforeHash);
	} catch (error) {
		return `write-refused: ${(error as Error).message}`;
	}
	const expected = back ? item.beforeHash : item.afterHash;
	return (await history.vault.read(item.path))?.sha256 === expected ? null : "readback-mismatch";
}

/**
 * Restores the backed-up original of each applied file whose current bytes are still exactly
 * what the tidy wrote. A file edited since then is listed and never overwritten. An original
 * that was not UTF-8 cannot go back through the host's text write; it stays in the backup.
 */
async function undoText(history: History, found: TidyBatch, path: string | undefined) {
	if (found.afterMove) throw new Error(`Link edits go back with their move batch ${found.afterMove}`);
	const results: TidyBatchItem[] = [];
	for (const item of found.items) {
		if (item.status !== "applied" || (path !== undefined && item.path !== path)) continue;
		const ready = await restorable(history, found, item);
		const reason = typeof ready === "string" ? ready : await write(history, item, ready.original, true);
		if (reason === null) item.status = "undone";
		results.push({ ...item, ...(reason ? { status: "skipped" as const, reason } : {}) });
	}
	if (path !== undefined && results.length === 0) throw new Error("The batch applied no such file");
	await history.store.write(`batches/${found.id}`, found);
	return { batchId: found.id, items: results };
}

/** Every applied link edit of the move batch, or the files that block taking them back. */
async function linkEdits(history: History, found: TidyBatch) {
	const ready: Restorable[] = [];
	const blocked: TidyBatchItem[] = [];
	for (const other of await tidyHistory(history.store, found.project)) {
		if (other.afterMove !== found.id) continue;
		for (const item of other.items.filter((entry) => entry.status === "applied")) {
			const result = await restorable(history, other, item);
			if (typeof result === "string") blocked.push({ ...item, status: "skipped", reason: result });
			else ready.push(result);
		}
	}
	return { ready, blocked };
}

/** Takes every link edit back, or none: a refused one puts the already restored ones forward again. */
async function restoreLinks(history: History, ready: Restorable[]): Promise<TidyBatchItem | null> {
	const restored: Restorable[] = [];
	for (const entry of ready) {
		const reason = await write(history, entry.item, entry.original, true);
		if (reason === null) {
			restored.push(entry);
			continue;
		}
		for (const done of restored) await write(history, done.item, done.written, false);
		return { ...entry.item, status: "skipped", reason };
	}
	return null;
}

/**
 * The link edits go back first, then the host undoes the moves. If any linked note changed since,
 * nothing is undone: the moved paths stay and so do the links that point at them. When the host
 * refuses the undo, the link edits are put forward again.
 */
async function undoMoves(history: History, found: TidyBatch) {
	const { vault } = history;
	if (found.undoneAt) throw new Error("This move batch is already undone");
	if (!vault.undoMoveBatch || !found.hostBatchId) throw new Error("The host cannot undo this move batch");
	const { ready, blocked } = await linkEdits(history, found);
	if (blocked.length > 0) return { batchId: found.id, status: "blocked" as const, items: blocked };
	const refused = await restoreLinks(history, ready);
	if (refused) return { batchId: found.id, status: "blocked" as const, items: [refused] };
	const result = await vault.undoMoveBatch(found.hostBatchId).catch(async (error: unknown) => {
		for (const entry of ready) await write(history, entry.item, entry.written, false);
		throw error;
	});
	await settle(history, found, ready);
	return { batchId: found.id, completed: result.completed, moves: result.items, links: ready.length };
}

/** Records the undone link edits and stops the plan's remaining link edits for the undone moves. */
async function settle(history: History, found: TidyBatch, restored: Restorable[]) {
	const { store } = history;
	for (const entry of restored) entry.item.status = "undone";
	for (const changed of new Set(restored.map((entry) => entry.batch)))
		await store.write(`batches/${changed.id}`, changed);
	found.undoneAt = history.now();
	await store.write(`batches/${found.id}`, found);
	const progress = await store.read<Progress>(`progress/${found.planId}`);
	if (!progress) return;
	// No move is in place any more, so no remaining link edit of the plan applies.
	progress.moved = [];
	await store.write(`progress/${found.planId}`, progress);
}

/** Undo of a whole batch or one file in it; a move batch goes back together with its link batches. */
export function createTidyHistory(store: TidyStore, vault: TidyVaultPorts, now: () => number = Date.now) {
	const history: History = { store, vault, now };
	async function undo(id: string, project: string | null, path?: string) {
		const found = await batchOf(history, id, project);
		if (found.kind === "text") return undoText(history, found, path);
		if (path !== undefined) throw new Error("A move batch is undone as a whole");
		return undoMoves(history, found);
	}
	return { undo };
}

function decodeUtf8(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return null;
	}
}
