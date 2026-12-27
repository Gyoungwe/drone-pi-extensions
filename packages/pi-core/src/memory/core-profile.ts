/**
 * Layer 0 Core Profile (`<memoryDir>/core-profile.md`):
 * - Always-on hot profile & locked rules (hard cap <=30 global, <=10 project, <=30 merged, <=500 tokens).
 * - Overflow demotes 1 unlocked item (lowest access count, oldest timestamp) to Layer 1 Markdown
 *   and records a `demoted_core` archive entry; refuses with ALL_ITEMS_LOCKED if all items are locked.
 * - Every write is guarded by `validateMemoryWrite`.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { splitFrontmatterBlock } from "@gyoungwe/node-runtime/frontmatter";
import type { MemoryAccessStat } from "./access-stats.js";
import {
	commitDemotion,
	type DemoteCoreProfileOptions,
	type DemotedCoreItem,
	stageDemotedLayer1,
} from "./core-profile-demote.js";
import { CORE_PROFILE_FILE, isMemoryOrigin, type MemoryOrigin } from "./entries.js";
import { assertSafeMemoryFile, atomicWrite } from "./files.js";
import { assertSafeMemoryWrite } from "./guard.js";
import { type MemoryLocation, memoryDirs } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";

export { CORE_PROFILE_FILE, type DemoteCoreProfileOptions, type DemotedCoreItem };
export const CORE_PROFILE_MAX_GLOBAL = 30;
export const CORE_PROFILE_MAX_PROJECT = 10;
export const CORE_PROFILE_MAX_MERGED = 30;
export const CORE_PROFILE_MAX_ITEM_CHARS = 120;
export const CORE_PROFILE_MAX_TOKENS = 500;

export type CoreProfileErrorCode =
	| "ALL_ITEMS_LOCKED"
	| "ITEM_NOT_FOUND"
	| "ITEM_TOO_LONG"
	| "TOKEN_BUDGET_EXCEEDED"
	| "LOCKED_ITEM"
	| "INVALID_INPUT";

export class CoreProfileError extends Error {
	constructor(
		readonly code: CoreProfileErrorCode,
		message: string,
	) {
		super(message);
		this.name = "CoreProfileError";
	}
}

export interface CoreProfileItem {
	readonly id: string;
	readonly locked: boolean;
	readonly category: string;
	readonly origin: MemoryOrigin;
	readonly updatedAt: string;
	readonly text: string;
}

export interface CoreProfileDocument {
	readonly v: 1;
	readonly kind: "core-profile";
	readonly maxItems: number;
	readonly updatedAt: string;
	readonly items: readonly CoreProfileItem[];
}

export interface UpsertCoreProfileInput {
	readonly id?: string;
	readonly category?: string;
	readonly text: string;
	readonly locked?: boolean;
	readonly origin?: MemoryOrigin;
	readonly updatedAt?: string;
}

export interface UpsertCoreProfileOptions {
	readonly actor?: string;
	readonly accessStats?: ReadonlyMap<string, MemoryAccessStat>;
	readonly undoGroupId?: string;
}

export interface UpsertCoreProfileResult {
	readonly item: CoreProfileItem;
	readonly demoted?: DemotedCoreItem;
	readonly document: CoreProfileDocument;
}

const ITEM_RE =
	/^-\s+\[id:(cp_[0-9a-f]{8})\]\s+\[locked:(true|false)\]\s+\[cat:([a-z0-9_-]{1,24})\]\s+\[src:([a-z_]+)\]\s+\[at:(\d{4}-\d{2}-\d{2})\]\s+(.+)$/u;
const CATEGORY_RE = /^[a-z0-9_-]{1,24}$/u;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export function estimateProfileTokens(text: string): number {
	const cjk = text.match(CJK_RE)?.length ?? 0;
	return cjk + Math.ceil(Math.max(0, text.length - cjk) / 4);
}

export const maxItemsForLocation = (location: MemoryLocation): number =>
	location.layer === "project" ? CORE_PROFILE_MAX_PROJECT : CORE_PROFILE_MAX_GLOBAL;

function normalizeText(raw: string): string {
	const clean = raw.replaceAll(/\s+/gu, " ").trim();
	if (!clean) throw new CoreProfileError("INVALID_INPUT", "Core profile item text cannot be empty.");
	if (clean.length > CORE_PROFILE_MAX_ITEM_CHARS)
		throw new CoreProfileError(
			"ITEM_TOO_LONG",
			`Core profile item exceeds ${CORE_PROFILE_MAX_ITEM_CHARS} chars (${clean.length}).`,
		);
	return clean;
}

function normalizeCategory(raw: string | undefined): string {
	const cat = (raw ?? "general").trim().toLowerCase();
	if (!CATEGORY_RE.test(cat))
		throw new CoreProfileError("INVALID_INPUT", `Invalid core profile category: ${cat}`);
	return cat;
}

const toDateStamp = (raw?: string) =>
	raw && /^\d{4}-\d{2}-\d{2}/u.test(raw) ? raw.slice(0, 10) : new Date().toISOString().slice(0, 10);

export const formatCoreProfileLine = (item: CoreProfileItem) =>
	`- [id:${item.id}] [locked:${item.locked}] [cat:${item.category}] [src:${item.origin}] [at:${item.updatedAt}] ${item.text}`;

export function serializeCoreProfile(doc: CoreProfileDocument): string {
	const body = doc.items.length > 0 ? `${doc.items.map(formatCoreProfileLine).join("\n")}\n` : "";
	return `---\nv: 1\nkind: core-profile\nmaxItems: ${doc.maxItems}\nupdatedAt: ${doc.updatedAt}\n---\n${body}`;
}

export function parseCoreProfile(raw: string, defaultMax = CORE_PROFILE_MAX_GLOBAL): CoreProfileDocument {
	const { hasFrontmatter, frontmatter, body } = splitFrontmatterBlock(raw);
	const fields: Record<string, string> = {};
	if (hasFrontmatter) {
		for (const line of frontmatter.split("\n")) {
			const idx = line.indexOf(":");
			if (idx > 0) fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
		}
	}
	const parsedMax = Number.parseInt(fields.maxItems ?? "", 10);
	const maxItems =
		Number.isInteger(parsedMax) && parsedMax > 0 ? Math.min(parsedMax, defaultMax) : defaultMax;
	const items: CoreProfileItem[] = [];
	for (const line of body.split(/\r?\n/u)) {
		const m = ITEM_RE.exec(line.trim());
		if (!m) continue;
		items.push({
			id: m[1],
			locked: m[2] === "true",
			category: m[3],
			origin: isMemoryOrigin(m[4]) ? m[4] : "user_manual",
			updatedAt: m[5],
			text: m[6].trim(),
		});
	}
	return {
		v: 1,
		kind: "core-profile",
		maxItems,
		updatedAt: fields.updatedAt || new Date().toISOString(),
		items,
	};
}

export function readCoreProfileFromDir(
	dir: string,
	defaultMax = CORE_PROFILE_MAX_GLOBAL,
): CoreProfileDocument {
	const path = assertSafeMemoryFile(dir, CORE_PROFILE_FILE);
	if (!existsSync(path))
		return { v: 1, kind: "core-profile", maxItems: defaultMax, updatedAt: "", items: [] };
	return parseCoreProfile(readFileSync(path, "utf8"), defaultMax);
}

export const readCoreProfile = (location: MemoryLocation): CoreProfileDocument =>
	readCoreProfileFromDir(memoryDirs(location).dir, maxItemsForLocation(location));

function pickDemotionVictim(
	items: readonly CoreProfileItem[],
	accessStats?: ReadonlyMap<string, MemoryAccessStat>,
): CoreProfileItem {
	const unlocked = items.filter((item) => !item.locked);
	if (unlocked.length === 0)
		throw new CoreProfileError(
			"ALL_ITEMS_LOCKED",
			`Core profile is full (${items.length}) and every item is locked.`,
		);
	return unlocked.slice().sort((a, b) => {
		const diff = (accessStats?.get(a.id)?.accessCount ?? 0) - (accessStats?.get(b.id)?.accessCount ?? 0);
		return diff !== 0 ? diff : a.updatedAt.localeCompare(b.updatedAt) || items.indexOf(a) - items.indexOf(b);
	})[0];
}

const totalTokens = (arr: readonly CoreProfileItem[]) =>
	arr.reduce((sum, it) => sum + estimateProfileTokens(it.text), 0);

/** Upsert a Core Profile item; auto-demotes 1 unlocked cold item to Layer 1 if at capacity. */
export function upsertCoreProfile(
	location: MemoryLocation,
	input: UpsertCoreProfileInput,
	options: UpsertCoreProfileOptions = {},
): UpsertCoreProfileResult {
	const category = normalizeCategory(input.category);
	const text = normalizeText(input.text);
	assertSafeMemoryWrite({ name: category, body: text });
	const actor = options.actor ?? "user";
	const maxItems = maxItemsForLocation(location);
	const { dir } = memoryDirs(location);
	return withMemoryDirLock(dir, () => {
		mkdirSync(dir, { recursive: true });
		const doc = readCoreProfileFromDir(dir, maxItems);
		const items = doc.items.slice();
		const existingIdx = input.id ? items.findIndex((item) => item.id === input.id) : -1;
		if (existingIdx >= 0 && items[existingIdx].locked && actor !== "user") {
			throw new CoreProfileError("LOCKED_ITEM", `Core profile item ${items[existingIdx].id} is locked.`);
		}
		const prev = existingIdx >= 0 ? items[existingIdx] : undefined;
		const item: CoreProfileItem = {
			id: prev?.id ?? `cp_${randomBytes(4).toString("hex")}`,
			locked: input.locked ?? prev?.locked ?? false,
			category,
			origin: input.origin ?? prev?.origin ?? "user_manual",
			updatedAt: toDateStamp(input.updatedAt),
			text,
		};
		let victim: CoreProfileItem | undefined;
		if (existingIdx >= 0) {
			items[existingIdx] = item;
		} else {
			if (items.length >= maxItems || totalTokens([...items, item]) > CORE_PROFILE_MAX_TOKENS) {
				victim = pickDemotionVictim(items, options.accessStats);
				items.splice(items.indexOf(victim), 1);
			}
			items.push(item);
		}
		if (totalTokens(items) > CORE_PROFILE_MAX_TOKENS) {
			throw new CoreProfileError(
				"TOKEN_BUDGET_EXCEEDED",
				`Core profile exceeds ${CORE_PROFILE_MAX_TOKENS} tokens.`,
			);
		}
		const updated: CoreProfileDocument = {
			v: 1,
			kind: "core-profile",
			maxItems,
			updatedAt: new Date().toISOString(),
			items,
		};
		let demoted: DemotedCoreItem | undefined;
		if (victim) {
			const staged = stageDemotedLayer1(dir, victim, actor, options.undoGroupId);
			demoted = commitDemotion(
				dir,
				serializeCoreProfile(updated),
				victim,
				formatCoreProfileLine(victim),
				staged,
				actor,
				options.undoGroupId,
			);
		} else {
			atomicWrite(assertSafeMemoryFile(dir, CORE_PROFILE_FILE), serializeCoreProfile(updated));
		}
		return { item, ...(demoted ? { demoted } : {}), document: updated };
	});
}

export function toggleCoreProfileLock(
	location: MemoryLocation,
	id: string,
	locked: boolean,
): CoreProfileItem {
	const { dir } = memoryDirs(location);
	return withMemoryDirLock(dir, () => {
		const doc = readCoreProfileFromDir(dir, maxItemsForLocation(location));
		const idx = doc.items.findIndex((item) => item.id === id);
		if (idx < 0) throw new CoreProfileError("ITEM_NOT_FOUND", `Core profile item not found: ${id}`);
		const items = doc.items.map((it, i) => (i === idx ? { ...it, locked } : it));
		const next: CoreProfileDocument = { ...doc, updatedAt: new Date().toISOString(), items };
		atomicWrite(assertSafeMemoryFile(dir, CORE_PROFILE_FILE), serializeCoreProfile(next));
		return items[idx];
	});
}

export function removeCoreProfileItem(
	location: MemoryLocation,
	id: string,
	actor = "user",
): CoreProfileItem | null {
	const { dir } = memoryDirs(location);
	return withMemoryDirLock(dir, () => {
		const doc = readCoreProfileFromDir(dir, maxItemsForLocation(location));
		const target = doc.items.find((item) => item.id === id);
		if (!target) return null;
		if (target.locked && actor !== "user") {
			throw new CoreProfileError("LOCKED_ITEM", `Core profile item ${id} is locked.`);
		}
		const next: CoreProfileDocument = {
			...doc,
			updatedAt: new Date().toISOString(),
			items: doc.items.filter((item) => item.id !== id),
		};
		atomicWrite(assertSafeMemoryFile(dir, CORE_PROFILE_FILE), serializeCoreProfile(next));
		return target;
	});
}

/** Demote a Core Profile item to Layer 1 Markdown under directory lock (write-first + compensation). */
export function demoteCoreProfileItem(
	location: MemoryLocation,
	id: string,
	options: DemoteCoreProfileOptions = {},
): DemotedCoreItem | null {
	const actor = options.actor ?? "user";
	const { dir } = memoryDirs(location);
	return withMemoryDirLock(dir, () => {
		const doc = readCoreProfileFromDir(dir, maxItemsForLocation(location));
		const target = doc.items.find((item) => item.id === id);
		if (!target) return null;
		if (target.locked && actor !== "user") {
			throw new CoreProfileError("LOCKED_ITEM", `Core profile item ${id} is locked.`);
		}
		const staged = stageDemotedLayer1(dir, target, actor, options.undoGroupId, options.name);
		const next: CoreProfileDocument = {
			...doc,
			updatedAt: new Date().toISOString(),
			items: doc.items.filter((item) => item.id !== id),
		};
		return commitDemotion(
			dir,
			serializeCoreProfile(next),
			target,
			formatCoreProfileLine(target),
			staged,
			actor,
			options.undoGroupId,
		);
	});
}

/** Merge project + global Core Profiles (project takes priority), capped at <=30 items & <=500 tokens. */
export function mergeCoreProfiles(
	globalItems: readonly CoreProfileItem[],
	projectItems: readonly CoreProfileItem[],
): CoreProfileItem[] {
	const merged: CoreProfileItem[] = [];
	const seen = new Set<string>();
	let tokens = 0;
	for (const item of [...projectItems, ...globalItems]) {
		if (seen.has(item.id) || merged.length >= CORE_PROFILE_MAX_MERGED) continue;
		const cost = estimateProfileTokens(item.text);
		if (tokens + cost > CORE_PROFILE_MAX_TOKENS) continue;
		seen.add(item.id);
		merged.push(item);
		tokens += cost;
	}
	return merged;
}
