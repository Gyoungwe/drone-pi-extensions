import type {
	TidyCategory,
	TidyFileChange,
	TidyMove,
	TidyNotice,
	TidyPlan,
	TidyPlanSummary,
	TidyRelink,
} from "./kb-tidy-catalog.js";
import { summarize } from "./kb-tidy-catalog.js";
import type { WikiReviewPorts } from "./wiki-review-ports.js";

type State = WikiReviewPorts["state"];

/** The Wiki review's per-record budget; a larger record is split into parts of at most this size. */
export const TIDY_RECORD_BYTES = 256 * 1024;
export const MAX_PENDING_TIDY_PLANS = 20;
const PART_BYTES = TIDY_RECORD_BYTES - 1024;
const PLAN_ID = /^[0-9a-f]{64}$/u;

/** The staged plan without file texts: what the review page lists and pages through. */
export interface StoredPlanIndex {
	summary: TidyPlanSummary;
	stagedAt: number;
	files: Array<Omit<TidyFileChange, "after" | "diff">>;
	moveList: TidyMove[];
	relinks: Array<Pick<TidyRelink, "path" | "baseHash">>;
	manualList: TidyNotice[];
	skippedList: TidyNotice[];
}

function split(json: string): string[] {
	const parts: string[] = [];
	let rest = json;
	while (rest.length > 0) {
		let size = Math.min(rest.length, PART_BYTES);
		while (Buffer.byteLength(JSON.stringify(rest.slice(0, size))) > PART_BYTES) size = Math.floor(size / 2);
		parts.push(rest.slice(0, size));
		rest = rest.slice(size);
	}
	return parts.length > 0 ? parts : [""];
}

export function checkPlanId(id: unknown): asserts id is string {
	if (typeof id !== "string" || !PLAN_ID.test(id)) throw new Error("Invalid tidy plan ID");
}

/** Chunked JSON records under one root: `<base>.<n>.json` parts within the per-record budget. */
function createTidyRecords(state: State, root: string) {
	async function put(path: string, value: unknown) {
		const current = await state.read(path);
		await state.write(path, value, current?.version ?? null);
	}
	/** Part 0 is written last and names the part count, so a reader never sees a half-written record. */
	async function write(base: string, value: unknown) {
		const parts = split(JSON.stringify(value));
		for (let index = parts.length - 1; index >= 0; index--)
			await put(`${root}/${base}.${index}.json`, { part: index, parts: parts.length, data: parts[index] });
	}
	async function read<T>(base: string): Promise<T | null> {
		const head = (await state.read(`${root}/${base}.0.json`))?.value as
			| { parts?: unknown; data?: unknown }
			| undefined;
		if (!head) return null;
		if (typeof head.parts !== "number" || typeof head.data !== "string")
			throw new Error(`Corrupt tidy record: ${base}`);
		let json = head.data;
		for (let index = 1; index < head.parts; index++) {
			const part = (await state.read(`${root}/${base}.${index}.json`))?.value as
				| { data?: unknown }
				| undefined;
			if (typeof part?.data !== "string") throw new Error(`Missing tidy record part: ${base}`);
			json += part.data;
		}
		return JSON.parse(json) as T;
	}
	async function list(directory: string, suffix: string): Promise<string[]> {
		try {
			const names = await state.list(`${root}/${directory}`);
			return names
				.filter((name) => name.endsWith(suffix))
				.map((name) => name.slice(0, -suffix.length))
				.sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}
	return { write, read, list };
}
type Records = ReturnType<typeof createTidyRecords>;

/** Stages a plan; the same plan ID is the same plan, so staging it again changes nothing. */
async function stagePlan(records: Records, plan: TidyPlan, now: number) {
	checkPlanId(plan.id);
	if (await records.read(`plans/${plan.id}.index`)) return { summary: summarize(plan), alreadyStaged: true };
	if ((await records.list("plans", ".index.0.json")).length >= MAX_PENDING_TIDY_PLANS)
		throw new Error("Staged tidy plan limit reached; discard or finish existing plans first");
	for (const [index, change] of plan.changes.entries())
		await records.write(`plans/${plan.id}.f${index}`, change);
	for (const [index, relink] of plan.relinks.entries())
		await records.write(`plans/${plan.id}.r${index}`, relink);
	const index: StoredPlanIndex = {
		summary: summarize(plan),
		stagedAt: now,
		files: plan.changes.map(({ after: _after, diff: _diff, ...file }) => file),
		moveList: plan.moveList,
		relinks: plan.relinks.map(({ path, baseHash }) => ({ path, baseHash })),
		manualList: plan.manualList,
		skippedList: plan.skippedList,
	};
	await records.write(`plans/${plan.id}.index`, index);
	return { summary: index.summary, alreadyStaged: false };
}

async function planIndex(records: Records, id: string, project: string | null): Promise<StoredPlanIndex> {
	checkPlanId(id);
	const index = await records.read<StoredPlanIndex>(`plans/${id}.index`);
	if (!index || index.summary.project !== project) throw new Error("Unknown tidy plan for this project");
	return index;
}

async function listPlans(records: Records, project: string | null) {
	const out: Array<TidyPlanSummary & { stagedAt: number }> = [];
	for (const id of await records.list("plans", ".index.0.json")) {
		const index = await records.read<StoredPlanIndex>(`plans/${id}.index`);
		if (index && index.summary.project === project) out.push({ ...index.summary, stagedAt: index.stagedAt });
	}
	return out.sort((a, b) => b.stagedAt - a.stagedAt);
}

/** One page of a plan's files, optionally one category, with each file's unified diff. */
async function planFiles(
	records: Records,
	id: string,
	project: string | null,
	page: { category?: TidyCategory; offset: number; limit: number },
) {
	const index = await planIndex(records, id, project);
	const matching = index.files
		.map((file, position) => ({ file, position }))
		.filter(({ file }) => !page.category || file.categories.includes(page.category));
	const items = [];
	for (const { position } of matching.slice(page.offset, page.offset + page.limit)) {
		const change = await records.read<TidyFileChange>(`plans/${id}.f${position}`);
		if (!change) throw new Error(`Missing staged tidy file ${position}`);
		const { after: _after, ...rest } = change;
		items.push(rest);
	}
	return { id, total: matching.length, offset: page.offset, limit: page.limit, items };
}

/** Plugin-private tidy records under `tidy/<vaultId>`; nothing here is written into the Vault. */
export function createTidyStore(state: State, vaultId: string) {
	const records = createTidyRecords(state, `tidy/${vaultId}`);
	return {
		...records,
		stage: (plan: TidyPlan, now: number) => stagePlan(records, plan, now),
		planIndex: (id: string, project: string | null) => planIndex(records, id, project),
		plans: (project: string | null) => listPlans(records, project),
		files: (id: string, project: string | null, page: Parameters<typeof planFiles>[3]) =>
			planFiles(records, id, project, page),
		change: (id: string, position: number) => records.read<TidyFileChange>(`plans/${id}.f${position}`),
		relink: (id: string, position: number) => records.read<TidyRelink>(`plans/${id}.r${position}`),
	};
}
export type TidyStore = ReturnType<typeof createTidyStore>;
