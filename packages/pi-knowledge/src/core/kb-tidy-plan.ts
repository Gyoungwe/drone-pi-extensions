import { createTwoFilesPatch } from "diff";
import { canRead } from "./files.js";
import type { KnowledgeIndexFiles } from "./index-runtime-ports.js";
import { type HealthCheckArgs, type HealthCheckSource, runHealthCheck } from "./kb-health.js";
import { type HealthInventory, healthInventory } from "./kb-health-inventory.js";
import {
	availableTidyCategories,
	parseTidyCategories,
	summarize,
	TIDY_CATEGORIES,
	TIDY_SCHEMA,
	type TidyFileChange,
	type TidyMove,
	type TidyNotice,
	type TidyPlan,
	type TidyPlanSummary,
	type TidyRelink,
} from "./kb-tidy-catalog.js";
import { type VaultNotes, vaultNotes } from "./kb-tidy-links.js";
import { planMoves } from "./kb-tidy-moves.js";
import { decodeStrict, tidyNote } from "./kb-tidy-note.js";
import { planRelinks, type RelinkSources } from "./kb-tidy-relink.js";
import { sha256 } from "./kb-tidy-text.js";

export interface TidyPlanArgs {
	/**
	 * The caller's project; notes of other projects are never listed or changed. When moves are
	 * planned they are only scanned for links into the moved paths, and a move they block is
	 * reported with a count, like the health check counts other projects' findings.
	 */
	project?: string | null;
	categories?: unknown;
	/** The knowledge bot's read-only path: the summary only, nothing is staged. */
	summaryOnly?: boolean;
}

export interface TidyPlanSource {
	files: KnowledgeIndexFiles;
	revision: number;
}

interface Collected extends RelinkSources {
	changes: TidyFileChange[];
	manual: TidyNotice[];
	skipped: TidyNotice[];
}

async function collect(
	source: TidyPlanSource,
	paths: string[],
	notes: VaultNotes,
	selected: ReadonlySet<(typeof TIDY_CATEGORIES)[number]>,
): Promise<Collected> {
	const out: Collected = {
		changes: [],
		manual: [],
		skipped: [],
		texts: new Map(),
		scans: new Map(),
		unreadable: { listed: [], hidden: 0 },
	};
	for (const path of paths) {
		let bytes: Uint8Array;
		try {
			bytes = await source.files.readBytes(path);
		} catch (error) {
			out.skipped.push({
				path,
				category: "encoding",
				reason: "unreadable",
				detail: (error as Error).message,
			});
			out.unreadable.listed.push(path);
			continue;
		}
		const note = tidyNote(path, bytes, notes, selected);
		out.manual.push(...note.notices);
		if (note.skipped) out.skipped.push(note.skipped);
		const hash = sha256(bytes);
		if (note.after !== null && note.before !== null) {
			const afterHash = sha256(note.after);
			const diff = createTwoFilesPatch(path, path, note.before, note.after, "", "", { context: 3 });
			out.changes.push({
				path,
				categories: note.categories,
				beforeHash: hash,
				afterHash,
				encoding: note.encoding,
				after: note.after,
				diff,
			});
			out.texts.set(path, { text: note.after, hash: afterHash });
		} else if (note.before !== null && !note.skipped && !note.encoding)
			out.texts.set(path, { text: note.before, hash });
		else if (note.before !== null) out.scans.set(path, { text: note.before, listed: true });
		else out.unreadable.listed.push(path);
	}
	return out;
}

/** Other projects' notes, read only to find links into the planned moves; never listed. */
async function scanOutside(source: TidyPlanSource, paths: string[], into: RelinkSources): Promise<void> {
	for (const path of paths) {
		const decoded = await source.files.readBytes(path).then(decodeStrict, () => null);
		if (decoded?.ok) into.scans.set(path, { text: decoded.text, listed: false });
		else into.unreadable.hidden++;
	}
}

/** A move stays in the caller's scope: project folder renames are always offered, like the health check lists them. */
function visibleMove(move: TidyMove, project: string | null): boolean {
	return (
		move.reason === "project-folder" ||
		canRead(move.from.endsWith(".md") ? move.from : `${move.from}/_.md`, project)
	);
}

interface MoveSection {
	moves: TidyMove[];
	relinks: TidyRelink[];
	notices: TidyNotice[];
}

/**
 * The move list for the host's batch move and the link edits it needs, over every note and
 * attachment: a move that would leave any link broken is listed for the user instead.
 */
async function moveSection(
	source: TidyPlanSource,
	inventory: HealthInventory,
	collected: Collected,
	project: string | null,
): Promise<MoveSection> {
	const all = [...inventory.notes].sort();
	const planned = planMoves(inventory.findings, all, inventory.attachmentPaths);
	const visible = planned.moves.filter((move) => visibleMove(move, project));
	const notices = planned.notices.filter((item) =>
		canRead(item.path.endsWith(".md") ? item.path : `${item.path}/_.md`, project),
	);
	if (visible.length === 0) return { moves: [], relinks: [], notices };
	const outside = all.filter((path) => !canRead(path, project));
	await scanOutside(source, outside, collected);
	const files = vaultNotes([...all, ...inventory.attachmentPaths]);
	const settled = planRelinks(files, visible, collected);
	return { moves: settled.moves, relinks: settled.relinks, notices: [...notices, ...settled.notices] };
}

/** The plan ID hashes everything the plan would do (not the index revision), so it is reproducible. */
function planId(plan: Omit<TidyPlan, "id">): string {
	return sha256(
		JSON.stringify([
			plan.schema,
			plan.project,
			plan.categories,
			plan.changes.map((change) => [change.path, change.beforeHash, change.afterHash]),
			plan.moveList,
			plan.relinks.map((relink) => [relink.path, relink.baseHash, relink.edits]),
		]),
	);
}

/**
 * One read-only pass that computes the whole tidy plan from the same inventory as the health
 * check: every selected category's rewrite of every readable note, with a unified diff each, the
 * move list for the host's batch move, and the link edits those moves need.
 */
export async function runTidyPlan(
	source: TidyPlanSource,
	args: TidyPlanArgs,
): Promise<TidyPlan | TidyPlanSummary> {
	const inventory = await healthInventory(source.files);
	const available = availableTidyCategories(inventory.logseq);
	const categories = parseTidyCategories(args.categories).filter((item) => available.includes(item));
	const selected = new Set(categories);
	const project = args.project ?? null;
	const all = [...inventory.notes].sort();
	const notes = vaultNotes(all);
	const collected = await collect(
		source,
		all.filter((path) => canRead(path, project)),
		notes,
		selected,
	);
	const moved = selected.has("moves")
		? await moveSection(source, inventory, collected, project)
		: { moves: [], relinks: [], notices: [] };
	const { moves: moveList, relinks, notices } = moved;
	const counts = Object.fromEntries(
		TIDY_CATEGORIES.map((category) => [
			category,
			collected.changes.filter((change) => change.categories.includes(category)).length,
		]),
	) as TidyPlan["counts"];
	counts.moves = moveList.length;
	const manualList = [...collected.manual, ...notices];
	const body: Omit<TidyPlan, "id"> = {
		schema: TIDY_SCHEMA,
		revision: source.revision,
		project,
		available,
		categories,
		counts,
		files: collected.changes.length,
		moves: moveList.length,
		manual: manualList.length,
		skipped: collected.skipped.length,
		changes: collected.changes,
		moveList,
		relinks,
		manualList,
		skippedList: collected.skipped,
	};
	const plan = { ...body, id: planId(body) };
	return args.summaryOnly ? summarize(plan) : plan;
}

/** The index's read-only whole-Vault passes: the health report and the tidy plan built on its inventory. */
export const isVaultPass = (op: string): op is "health" | "tidyPlan" => op === "health" || op === "tidyPlan";
export function runVaultPass(
	op: "health" | "tidyPlan",
	source: HealthCheckSource,
	args: HealthCheckArgs & TidyPlanArgs,
): Promise<object> {
	return op === "health" ? runHealthCheck(source, args) : runTidyPlan(source, args);
}
