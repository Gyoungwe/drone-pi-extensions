import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BUILTIN_CATEGORY_SET,
	BUILTIN_SYNONYM_MAP,
	CATEGORY_REGISTRY_SCHEMA,
	CategoryRegistryConflictError,
	defaultCategoryRegistry,
	isValidDynamicCategorySlug,
	MAX_CUSTOM_CATEGORIES,
	mergeWithBuiltins,
	normalizeAliases,
	normalizeCategoryToken,
	parseRegistryJson,
	safeCategoryRegistryPath,
	type VaultCategoryEntry,
	type VaultCategoryRegistry,
	validateCategoryFolder,
} from "./category-registry.js";
import { allowedSegment, readNoteFile, safeNotePath } from "./files.js";
import { parseFrontmatter } from "./ingest-frontmatter.js";
import { noteCategory } from "./note-category.js";

function levenshtein(left: string, right: string): number {
	if (Math.abs(left.length - right.length) > 1) return 2;
	let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
	for (let i = 1; i <= left.length; i++) {
		const curr = [i];
		for (let j = 1; j <= right.length; j++) {
			const cost = left[i - 1] === right[j - 1] ? 0 : 1;
			curr.push(Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
		}
		prev = curr;
	}
	return prev[right.length] ?? 2;
}

export function findCategoryCollision(
	candidate: { id: string; label?: string; aliases?: readonly string[]; ignoreId?: string },
	registry: VaultCategoryRegistry,
): { existingId: string; reason: string } | null {
	const tokens = [
		candidate.id,
		...(candidate.label ? [normalizeCategoryToken(candidate.label)] : []),
		...normalizeAliases(candidate.aliases),
	].filter(Boolean);
	for (const token of tokens) {
		const builtin = BUILTIN_SYNONYM_MAP.get(token);
		if (builtin && builtin !== candidate.ignoreId)
			return { existingId: builtin, reason: `token "${token}" matches built-in category "${builtin}"` };
	}
	for (const entry of registry.categories) {
		if (entry.id === candidate.ignoreId) continue;
		const existing = new Set([
			entry.id,
			...(entry.label ? [normalizeCategoryToken(entry.label)] : []),
			...entry.aliases,
		]);
		for (const token of tokens)
			if (existing.has(token))
				return {
					existingId: entry.id,
					reason: `token "${token}" collides with existing category "${entry.id}"`,
				};
		if (
			/^[a-z0-9-]+$/.test(candidate.id) &&
			/^[a-z0-9-]+$/.test(entry.id) &&
			candidate.id.length >= 4 &&
			entry.id.length >= 4 &&
			levenshtein(candidate.id, entry.id) <= 1
		)
			return {
				existingId: entry.id,
				reason: `id "${candidate.id}" is too close to existing category "${entry.id}"`,
			};
	}
	return null;
}

export type CategoryMutationAction = "create" | "rename" | "promote" | "delete" | "merge";

export interface CategoryMutationInput {
	action: CategoryMutationAction;
	expectedRevision: number;
	id?: string;
	label?: string;
	aliases?: string[];
	folder?: string;
	pinned?: boolean;
	createdBy?: "user" | "ai";
	sourceId?: string;
	targetId?: string;
	rewriteNotes?: boolean;
}

export interface CategoryMutationResult {
	registry: VaultCategoryRegistry;
	rewritten?: number;
	skipped?: number;
	rewrittenPaths?: string[];
}

const vaultWriteQueues = new Map<string, Promise<unknown>>();

function enqueueVaultWrite<T>(vaultReal: string, task: () => Promise<T>): Promise<T> {
	const previous = vaultWriteQueues.get(vaultReal) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(task);
	const settled = next
		.catch(() => undefined)
		.finally(() => {
			if (vaultWriteQueues.get(vaultReal) === settled) vaultWriteQueues.delete(vaultReal);
		});
	vaultWriteQueues.set(vaultReal, settled);
	return next;
}

async function readStrictRegistry(filePath: string): Promise<VaultCategoryRegistry> {
	try {
		const st = await lstat(filePath);
		if (st.isSymbolicLink() || !st.isFile()) throw new Error("Category registry must be a regular file");
		return parseRegistryJson(await readFile(filePath, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return defaultCategoryRegistry();
		throw new Error(`Cannot mutate corrupt category registry (${filePath}): ${(error as Error).message}`);
	}
}

function entriesToPersist(categories: readonly VaultCategoryEntry[]): VaultCategoryEntry[] {
	return categories.filter((entry) => {
		if (!entry.builtIn) return true;
		return Boolean(entry.label || entry.aliases.length || entry.folder || entry.pinned !== undefined);
	});
}

async function writeAndVerifyRegistry(
	dirPath: string,
	filePath: string,
	next: VaultCategoryRegistry,
): Promise<VaultCategoryRegistry> {
	const persisted: VaultCategoryRegistry = {
		schema: CATEGORY_REGISTRY_SCHEMA,
		version: 1,
		revision: next.revision,
		updatedAt: next.updatedAt,
		categories: entriesToPersist(next.categories),
	};
	await mkdir(dirPath, { recursive: true, mode: 0o700 });
	const tmpPath = join(dirPath, `knowledge-categories.${randomUUID()}.tmp`);
	const payload = `${JSON.stringify(persisted, null, "\t")}\n`;
	try {
		await writeFile(tmpPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
		await rename(tmpPath, filePath);
	} catch (error) {
		await unlink(tmpPath).catch(() => undefined);
		throw error;
	}
	const verified = parseRegistryJson(await readFile(filePath, "utf8"));
	if (verified.revision !== next.revision || verified.categories.length !== next.categories.length)
		throw new Error("Category registry read-back verification failed");
	return verified;
}

function applyCreate(
	current: VaultCategoryRegistry,
	input: CategoryMutationInput,
	now: string,
): VaultCategoryEntry[] {
	const rawId = input.id?.trim() || input.label?.trim() || "";
	const id = normalizeCategoryToken(rawId);
	if (!isValidDynamicCategorySlug(id))
		throw new Error(`Invalid category id "${rawId}": use 2-32 lowercase/Chinese slug chars, no stopwords`);
	const label = (input.label?.trim() || id).slice(0, 64);
	const aliases = normalizeAliases(input.aliases, id);
	const folder = validateCategoryFolder(input.folder);
	const customCount = current.categories.filter((entry) => !entry.builtIn).length;
	if (customCount >= MAX_CUSTOM_CATEGORIES)
		throw new Error(
			`Custom category limit reached (${MAX_CUSTOM_CATEGORIES}); merge or delete unused categories`,
		);
	const collision = findCategoryCollision({ id, label, aliases }, current);
	if (collision)
		throw new Error(
			`Category collides with existing "${collision.existingId}" (${collision.reason}); reuse it instead`,
		);
	const entry: VaultCategoryEntry = {
		id,
		label,
		aliases,
		...(folder ? { folder } : {}),
		builtIn: false,
		createdBy: input.createdBy ?? "user",
		createdAt: now,
		...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
	};
	return [...current.categories, entry];
}

function applyRename(current: VaultCategoryRegistry, input: CategoryMutationInput): VaultCategoryEntry[] {
	const id = normalizeCategoryToken(input.id ?? "");
	const index = current.categories.findIndex((entry) => entry.id === id);
	const existing = index >= 0 ? current.categories[index] : undefined;
	if (!existing) throw new Error(`Unknown category: ${input.id ?? ""}`);
	const label = input.label !== undefined ? input.label.trim().slice(0, 64) : existing.label;
	const aliases = input.aliases !== undefined ? normalizeAliases(input.aliases, id) : existing.aliases;
	const folder = input.folder !== undefined ? validateCategoryFolder(input.folder) : existing.folder;
	const collision = findCategoryCollision({ id, label, aliases, ignoreId: id }, current);
	if (collision)
		throw new Error(`Category update collides with existing "${collision.existingId}" (${collision.reason})`);
	const updated: VaultCategoryEntry = {
		...existing,
		label,
		aliases,
		...(folder ? { folder } : {}),
		...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
	};
	if (input.folder === "") delete updated.folder;
	return current.categories.map((entry, idx) => (idx === index ? updated : entry));
}

function applyDelete(current: VaultCategoryRegistry, input: CategoryMutationInput): VaultCategoryEntry[] {
	const id = normalizeCategoryToken(input.id ?? "");
	if (BUILTIN_CATEGORY_SET.has(id)) throw new Error(`Built-in category "${id}" cannot be deleted`);
	const next = current.categories.filter((entry) => entry.id !== id);
	if (next.length === current.categories.length)
		throw new Error(`Unknown custom category: ${input.id ?? ""}`);
	return next;
}

function applyMerge(
	current: VaultCategoryRegistry,
	input: CategoryMutationInput,
): { categories: VaultCategoryEntry[]; sourceId: string; targetId: string } {
	const sourceId = normalizeCategoryToken(input.sourceId ?? "");
	const targetId = normalizeCategoryToken(input.targetId ?? "");
	if (!sourceId || !targetId) throw new Error("merge requires both sourceId and targetId");
	if (sourceId === targetId) throw new Error("Cannot merge a category into itself");
	if (BUILTIN_CATEGORY_SET.has(sourceId))
		throw new Error(`Built-in category "${sourceId}" cannot be merged away`);
	const target = current.categories.find((entry) => entry.id === targetId);
	if (!target) throw new Error(`Unknown target category: ${targetId}`);
	const source = current.categories.find((entry) => entry.id === sourceId);
	const mergedAliases = normalizeAliases(
		[...target.aliases, sourceId, ...(source ? [source.label, ...source.aliases] : [])],
		targetId,
	);
	const categories = current.categories
		.filter((entry) => entry.id !== sourceId)
		.map((entry) => (entry.id === targetId ? { ...entry, aliases: mergedAliases } : entry));
	return { categories, sourceId, targetId };
}

function rewriteFrontmatterCategory(text: string, targetId: string): string | null {
	const parsed = parseFrontmatter(text);
	if (!parsed.data) return null;
	if (parsed.data.category === undefined && parsed.data.type === undefined) return null;
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
	if (!match) return null;
	const headerLines = (match[1] ?? "").split(/\r?\n/);
	const catIdx = headerLines.findIndex((line) => /^category\s*:/i.test(line));
	if (catIdx >= 0) headerLines[catIdx] = `category: ${targetId}`;
	else {
		const typeIdx = headerLines.findIndex((line) => /^type\s*:/i.test(line));
		headerLines.splice(typeIdx >= 0 ? typeIdx + 1 : headerLines.length, 0, `category: ${targetId}`);
	}
	const rest = text.slice(match[0].length);
	return `---${newline}${headerLines.join(newline)}${newline}---${newline}${rest}`;
}

async function walkMarkdownPaths(vaultReal: string, relDir = "", out: string[] = []): Promise<string[]> {
	const entries = await readdir(relDir ? join(vaultReal, relDir) : vaultReal, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !allowedSegment(entry.name)) continue;
		const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
		if (entry.isDirectory()) await walkMarkdownPaths(vaultReal, rel, out);
		else if (entry.isFile() && entry.name.endsWith(".md")) out.push(rel);
	}
	return out;
}

async function rewriteMergedNotes(
	vaultReal: string,
	sourceId: string,
	targetId: string,
	beforeRegistry: VaultCategoryRegistry,
): Promise<{ rewritten: number; skipped: number; rewrittenPaths: string[] }> {
	const paths = await walkMarkdownPaths(vaultReal);
	let rewritten = 0;
	let skipped = 0;
	const rewrittenPaths: string[] = [];
	for (const relPath of paths) {
		const note = await readNoteFile(vaultReal, relPath);
		if (noteCategory({ path: relPath, body: note.text }, beforeRegistry) !== sourceId) continue;
		const updated = rewriteFrontmatterCategory(note.text, targetId);
		if (!updated || updated === note.text) {
			skipped++;
			continue;
		}
		const full = await safeNotePath(vaultReal, relPath);
		const tmp = join(dirname(full), `.${randomUUID()}.tmp`);
		try {
			await writeFile(tmp, updated, { encoding: "utf8", flag: "wx" });
			await rename(tmp, full);
		} catch (error) {
			await unlink(tmp).catch(() => undefined);
			throw error;
		}
		rewritten++;
		rewrittenPaths.push(relPath);
	}
	return { rewritten, skipped, rewrittenPaths };
}

export async function mutateVaultCategoryRegistry(
	vault: string,
	input: CategoryMutationInput,
): Promise<CategoryMutationResult> {
	const { vaultReal, dirPath, filePath } = await safeCategoryRegistryPath(vault);
	return enqueueVaultWrite(vaultReal, async () => {
		const current = await readStrictRegistry(filePath);
		if (input.expectedRevision !== current.revision)
			throw new CategoryRegistryConflictError(input.expectedRevision, current.revision);
		const now = new Date().toISOString();
		let nextCategories: VaultCategoryEntry[];
		let mergeIds: { sourceId: string; targetId: string } | null = null;
		if (input.action === "create" || input.action === "promote")
			nextCategories = applyCreate(current, input, now);
		else if (input.action === "rename") nextCategories = applyRename(current, input);
		else if (input.action === "delete") nextCategories = applyDelete(current, input);
		else if (input.action === "merge") {
			const merged = applyMerge(current, input);
			nextCategories = merged.categories;
			mergeIds = { sourceId: merged.sourceId, targetId: merged.targetId };
		} else throw new Error(`Unknown category action: ${String(input.action)}`);
		const verified = await writeAndVerifyRegistry(dirPath, filePath, {
			schema: CATEGORY_REGISTRY_SCHEMA,
			version: 1,
			revision: current.revision + 1,
			updatedAt: now,
			categories: mergeWithBuiltins(nextCategories),
		});
		if (mergeIds && input.rewriteNotes)
			return {
				registry: verified,
				...(await rewriteMergedNotes(vaultReal, mergeIds.sourceId, mergeIds.targetId, current)),
			};
		return { registry: verified };
	});
}
