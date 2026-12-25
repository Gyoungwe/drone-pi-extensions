import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { guardCompletedAt, normalizeChronology } from "./chronology.js";
import { contentHash, listMemoryDir, serializeMemory } from "./entries.js";
import { atomicWrite, rebuildMemoryIndex } from "./files.js";
import { type MemoryLocation, memoryDirs } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import { migrateLegacyMemory } from "./migrate.js";

export interface ObservationRow {
	id: number;
	title: string;
	body: string;
	kind: string;
	author?: string | null;
	claim?: string | null;
	promoted_to?: string | null;
	/** Original message/note timestamp with explicit timezone; never overwritten by `saved_at`. */
	sent_at?: string | null;
	event_or_due_date?: string | null;
	completed_at?: string | null;
	saved_at?: string | null;
	expires_at?: string | null;
}

function checkPath(path: string) {
	for (
		let part = resolve(path);
		part !== dirname(part) && dirname(part) !== dirname(dirname(part));
		part = dirname(part)
	) {
		if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`Linked memory path: ${part}`);
	}
}

function render(source: string, row: ObservationRow) {
	if (!Number.isSafeInteger(row.id) || typeof row.title !== "string" || typeof row.body !== "string")
		throw new Error("Invalid observation");
	const ref = `sqlite:${contentHash(source)}:${row.id}`;
	const file = `observation_${contentHash(ref)}.md`;
	// Iron laws: keep original `sent_at` verbatim (never replaced by `saved_at`), and guard `completed_at`.
	const chronology = normalizeChronology({
		sentAt: row.sent_at ?? undefined,
		eventOrDueDate: row.event_or_due_date ?? undefined,
		completedAt: guardCompletedAt(row.completed_at, row.body),
		savedAt: row.saved_at ?? undefined,
		expiresAt: row.expires_at ?? undefined,
	});
	const text = serializeMemory({
		name: row.title.trim() || `Observation ${row.id}`,
		description: row.kind,
		type: "reference",
		body: row.body,
		...(row.author ? { author: row.author } : {}),
		...(row.claim === "fact" || row.claim === "judgment" ? { claim: row.claim } : {}),
		sources: [{ kind: "note", ref, label: row.promoted_to ? "promoted" : "observation" }],
		...chronology,
	});
	return { file, text };
}

/** Caller selects a trusted destination explicitly. No paths from the old database are followed. */
export function importObservations(location: MemoryLocation, source: string, rows: ObservationRow[]) {
	const { dir, legacy } = memoryDirs(location);
	checkPath(dir);
	checkPath(legacy);
	const batch = new Map(
		rows.map((row) => {
			const { file, text } = render(source, row);
			return [file, text];
		}),
	);
	if (batch.size !== rows.length) throw new Error("Duplicate observation id");
	migrateLegacyMemory(legacy, dir);
	return withMemoryDirLock(dir, () => {
		mkdirSync(dir, { recursive: true });
		let inserted = 0;
		for (const [file, text] of batch) {
			const path = join(dir, file);
			checkPath(path);
			if (existsSync(path)) {
				if (readFileSync(path, "utf8") !== text) throw new Error(`Observation conflict: ${file}`);
			} else {
				atomicWrite(path, text);
				inserted++;
			}
		}
		rebuildMemoryIndex(dir);
		const actual = new Map(listMemoryDir(dir).map((entry) => [entry.file, entry.text]));
		for (const [file, text] of batch)
			if (actual.get(file) !== text) throw new Error(`Observation read-back failed: ${file}`);
		return { inserted, verified: batch.size };
	});
}
