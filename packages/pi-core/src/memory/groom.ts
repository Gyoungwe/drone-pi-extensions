import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { type MemoryChronology, mergeChronologyMany } from "./chronology.js";
import {
	contentHash,
	isActiveEntry,
	listMemoryDir,
	type MemoryFile,
	type MemorySource,
	type MemoryType,
	memorySlug,
	normalizeMemorySources,
	serializeMemory,
	sortEntries,
} from "./entries.js";
import { assertSafeProjectMemoryPaths } from "./files.js";
import { validateMemoryWrite } from "./guard.js";
import type { MemoryLayer, MemoryLocation } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import { externallyModified, type MemoryRevision, readRevisions } from "./revisions.js";
import { type MemoryChange, openMemoryLayer, USER_AUTHOR } from "./store.js";

/** Closed set: grooming never does anything else. */
export const GROOM_ACTIONS = ["merge", "supersede", "compress"] as const;
export type GroomAction = (typeof GROOM_ACTIONS)[number];
export type GroomErrorCode = "BASELINE_HASH_MISMATCH" | "USER_PROTECTED" | "GROOM_INVALID";

export class MemoryGroomError extends Error {
	constructor(
		readonly code: GroomErrorCode,
		message: string,
	) {
		super(message);
		this.name = "MemoryGroomError";
	}
}

export interface GroomResult {
	file: string;
	name: string;
	description: string;
	body: string;
}

export interface GroomSuggestion {
	id: string;
	action: GroomAction;
	title: string;
	reason: string;
	type: MemoryType;
	host: string | null;
	affectedFiles: string[];
	baselines: { file: string; hash: string }[];
	baselineHash: string;
	userProtected: boolean;
	/** The rewritten entry (`merge`/`compress`); `null` for `supersede`, which only removes. */
	result: GroomResult | null;
	removes: string[];
	before: string;
	after: string;
	diff: { file: string; before: string; after: string | null }[];
}

export interface GroomPreview {
	v: 1;
	layer: MemoryLayer;
	suggestions: GroomSuggestion[];
}

export interface GroomApplyResult {
	v: 1;
	applied: true;
	id: string;
	action: GroomAction;
	affectedFiles: string[];
	revisionIds: number[];
	changes: MemoryChange[];
}

const MERGE_MIN_SIMILARITY = 0.6;
const MERGE_MAX_BODY_CHARS = 4000;
const COMPRESS_MIN_SAVING = 40;
export const DEFAULT_GROOM_LIMIT = 20;

const normLine = (line: string) => line.replaceAll(/\s+/gu, " ").trim().toLowerCase();
const groupKey = (e: MemoryFile) => `${e.type}\0${e.host?.toLowerCase() ?? ""}`;

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;
const CJK_ANY_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function tokens(text: string): Set<string> {
	const normalized = text.normalize("NFKC").toLowerCase();
	const out = new Set<string>();
	for (const match of normalized.matchAll(CJK_RUN_RE)) {
		const run = match[0];
		for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
	}
	const nonCjk = normalized.replaceAll(CJK_ANY_RE, " ");
	for (const token of nonCjk.match(/[\p{L}\p{N}][\p{L}\p{N}._-]+/gu) ?? []) {
		if (token.length > 1) out.add(token);
	}
	return out;
}

function jaccardSets(ta: ReadonlySet<string>, tb: ReadonlySet<string>): number {
	if (ta.size < 3 || tb.size < 3) return 0;
	let shared = 0;
	for (const t of ta) if (tb.has(t)) shared += 1;
	return shared / (ta.size + tb.size - shared);
}

export function jaccard(a: string, b: string): number {
	return jaccardSets(tokens(a), tokens(b));
}

/** Deterministic, meaning-preserving cleanup: trailing spaces, blank-line runs and repeated lines. */
export function compressBody(body: string): string {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of body.replaceAll(/\r\n?/gu, "\n").split("\n")) {
		const line = raw.trimEnd();
		const key = normLine(line);
		if (key) {
			if (seen.has(key)) continue;
			seen.add(key);
		} else if (out.length === 0 || out.at(-1) === "") continue;
		out.push(line);
	}
	return out.join("\n").trim();
}

function mergeBodies(keep: string, others: readonly string[]): string {
	const have = new Set(keep.split(/\r?\n/u).map(normLine).filter(Boolean));
	const extra: string[] = [];
	for (const body of others) {
		for (const line of body.split(/\r?\n/u)) {
			const key = normLine(line);
			if (!key || have.has(key)) continue;
			have.add(key);
			extra.push(line.trimEnd());
		}
	}
	return extra.length ? `${keep.trim()}\n${extra.join("\n")}` : keep.trim();
}

function lastRevisionId(file: string, rows: readonly MemoryRevision[]): number {
	let id = 0;
	for (const row of rows) if (row.file === file && row.id > id) id = row.id;
	return id;
}

interface Ctx {
	rows: MemoryRevision[];
	protectedFiles: Set<string>;
}

function build(
	ctx: Ctx,
	action: GroomAction,
	members: readonly MemoryFile[],
	keep: MemoryFile | null,
	result: GroomResult | null,
	reason: string,
): GroomSuggestion {
	const affectedFiles = members.map((m) => m.file).sort();
	const baselines = affectedFiles.map((file) => ({
		file,
		hash: contentHash(members.find((m) => m.file === file)?.text ?? ""),
	}));
	const removes = members.filter((m) => m.file !== keep?.file).map((m) => m.file);
	const primary = keep ?? members[0];
	const diff = members.map((m) => ({
		file: m.file,
		before: m.text,
		after: m.file !== keep?.file ? null : result ? renderAfter(m, result, members) : m.text,
	}));
	const baselineHash = sha256Hex(
		JSON.stringify({
			action,
			keep: keep?.file ?? null,
			removes,
			baselines,
			diff: diff.map((d) => ({ file: d.file, after: d.after === null ? null : contentHash(d.after) })),
		}),
	);
	return {
		id: `groom_${sha256Hex(`${action}\n${affectedFiles.join("\n")}`).slice(0, 16)}`,
		action,
		title: `${action}: ${primary.name}`,
		reason,
		type: primary.type,
		host: primary.host ?? null,
		affectedFiles,
		baselines,
		baselineHash,
		userProtected: affectedFiles.some((f) => ctx.protectedFiles.has(f)),
		result,
		removes,
		before: members.map((m) => `# ${m.file}\n${m.body.trim()}`).join("\n\n"),
		after: result ? result.body : (keep?.body.trim() ?? ""),
		diff,
	};
}

function mergedMeta(members: readonly MemoryFile[]): MemoryChronology & {
	claim: "fact" | "judgment";
	sources: MemorySource[];
} {
	const claim = members.every((m) => m.claim === "fact") ? "fact" : "judgment";
	return {
		claim,
		sources: normalizeMemorySources(members.flatMap((m) => m.sources ?? [])),
		...mergeChronologyMany(members),
	};
}

/** Exactly what `groomApply` will write for the kept file (written as the user, so `edited: user`). */
function renderAfter(entry: MemoryFile, result: GroomResult, members: readonly MemoryFile[]): string {
	return serializeMemory({
		type: entry.type,
		name: result.name,
		description: result.description,
		body: result.body,
		...(entry.author ? { author: entry.author } : {}),
		edited: "user",
		...mergedMeta(members),
		...(entry.host ? { host: entry.host } : {}),
	});
}

function supersedeGroups(ctx: Ctx, entries: readonly MemoryFile[], used: Set<string>): GroomSuggestion[] {
	const groups = new Map<string, MemoryFile[]>();
	for (const e of entries) {
		const key = `${groupKey(e)}\0${memorySlug(e.name)}`;
		groups.set(key, [...(groups.get(key) ?? []), e]);
	}
	const out: GroomSuggestion[] = [];
	for (const members of groups.values()) {
		if (members.length < 2) continue;
		const keep = members
			.slice()
			.sort(
				(a, b) =>
					lastRevisionId(b.file, ctx.rows) - lastRevisionId(a.file, ctx.rows) || b.file.localeCompare(a.file),
			)[0];
		for (const m of members) used.add(m.file);
		const reason = `${members.length} entries share the title "${keep.name}"; keep the most recently written ${keep.file} and retire the older ones.`;
		out.push(build(ctx, "supersede", members, keep, null, reason));
	}
	return out;
}

function mergePairs(ctx: Ctx, entries: readonly MemoryFile[], used: Set<string>): GroomSuggestion[] {
	const out: GroomSuggestion[] = [];
	const entryTokens = entries.map((e) => (used.has(e.file) ? null : tokens(`${e.name} ${e.body}`)));
	for (let i = 0; i < entries.length; i += 1) {
		const a = entries[i];
		const ta = entryTokens[i];
		if (used.has(a.file) || !ta) continue;
		for (let j = i + 1; j < entries.length; j += 1) {
			const b = entries[j];
			const tb = entryTokens[j];
			if (used.has(b.file) || !tb || groupKey(a) !== groupKey(b)) continue;
			const score = jaccardSets(ta, tb);
			if (score < MERGE_MIN_SIMILARITY) continue;
			const body = mergeBodies(a.body, [b.body]);
			if (body.length > MERGE_MAX_BODY_CHARS) continue;
			used.add(a.file);
			used.add(b.file);
			const result = { file: a.file, name: a.name, description: a.description || a.name, body };
			const reason = `${a.file} and ${b.file} overlap (${Math.round(score * 100)}% shared terms, same type${a.host ? ` and host ${a.host}` : ""}); fold the new lines of ${b.file} into ${a.file}.`;
			out.push(build(ctx, "merge", [a, b], a, result, reason));
			break;
		}
	}
	return out;
}

function compressions(ctx: Ctx, entries: readonly MemoryFile[], used: Set<string>): GroomSuggestion[] {
	const out: GroomSuggestion[] = [];
	for (const e of entries) {
		if (used.has(e.file)) continue;
		const body = compressBody(e.body);
		const saving = e.body.trim().length - body.length;
		if (!body || saving < COMPRESS_MIN_SAVING) continue;
		used.add(e.file);
		const result = { file: e.file, name: e.name, description: e.description || e.name, body };
		const reason = `Remove repeated lines and blank-line runs (${saving} chars shorter, same content).`;
		out.push(build(ctx, "compress", [e], e, result, reason));
	}
	return out;
}

function computeSuggestions(dir: string): GroomSuggestion[] {
	const entries = sortEntries(listMemoryDir(dir).filter(isActiveEntry));
	const rows = readRevisions(dir);
	const protectedFiles = new Set(
		entries
			.filter((e) => e.locked === true || externallyModified(dir, e.file, e.text, rows))
			.map((e) => e.file),
	);
	const ctx: Ctx = { rows, protectedFiles };
	const used = new Set<string>();
	return [
		...supersedeGroups(ctx, entries, used),
		...mergePairs(ctx, entries, used),
		...compressions(ctx, entries, used),
	];
}

/** Read-only grooming preview for one layer: never writes, never calls a model. */
export function groomPreview(location: MemoryLocation, options: { limit?: number } = {}): GroomPreview {
	if (location.layer === "project" && location.projectPath)
		assertSafeProjectMemoryPaths(location.projectPath);
	const { dir } = openMemoryLayer(location, { migrate: false });
	const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? DEFAULT_GROOM_LIMIT)));
	return { v: 1, layer: location.layer, suggestions: computeSuggestions(dir).slice(0, limit) };
}

/**
 * Apply one previewed suggestion as the user. Under the directory lock the preview is recomputed
 * and the suggestion is looked up by `id`, so only pi-core's own closed-set result can be written;
 * any drift since the preview, or any user-protected file, refuses the whole suggestion.
 */
export function groomApply(
	location: MemoryLocation,
	input: { id: string; baselineHash: string },
): GroomApplyResult {
	if (
		typeof input?.id !== "string" ||
		typeof input.baselineHash !== "string" ||
		!/^groom_[0-9a-f]{16}$/u.test(input.id)
	)
		throw new MemoryGroomError("GROOM_INVALID", "groomApply needs a preview `id` and its `baselineHash`");
	const store = openMemoryLayer(location);
	return withMemoryDirLock(store.dir, () => {
		const s = computeSuggestions(store.dir).find((item) => item.id === input.id);
		if (!s || s.baselineHash !== input.baselineHash)
			throw new MemoryGroomError(
				"BASELINE_HASH_MISMATCH",
				`memory changed since the grooming preview (${input.id}); preview again before applying`,
			);
		if (s.userProtected)
			throw new MemoryGroomError(
				"USER_PROTECTED",
				`${s.affectedFiles.join(", ")} includes a user-protected entry`,
			);
		if (!(GROOM_ACTIONS as readonly string[]).includes(s.action))
			throw new MemoryGroomError("GROOM_INVALID", "unknown action");
		const changes: MemoryChange[] = [];
		if (s.result) {
			const meta = mergedMeta(listMemoryDir(store.dir).filter((e) => s.affectedFiles.includes(e.file)));
			const check = validateMemoryWrite({
				name: s.result.name,
				description: s.result.description,
				body: s.result.body,
				sources: meta.sources,
			});
			if (!check.ok) throw new MemoryGroomError("GROOM_INVALID", check.reason);
			changes.push(
				store.save(USER_AUTHOR, {
					file: s.result.file,
					type: s.type,
					name: s.result.name,
					description: s.result.description,
					body: s.result.body,
					...meta,
					...(meta.completedAt ? { completionConfirmed: true } : {}),
				}),
			);
		}
		for (const file of s.removes) {
			const change = store.forget(USER_AUTHOR, file);
			if (change) changes.push(change);
		}
		return {
			v: 1,
			applied: true,
			id: s.id,
			action: s.action,
			affectedFiles: s.affectedFiles,
			revisionIds: changes.map((c) => c.revisionId),
			changes,
		};
	});
}
