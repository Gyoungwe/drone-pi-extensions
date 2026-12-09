import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileVersion } from "./files.js";

export const CATEGORY_REGISTRY_SCHEMA = "pi-knowledge-categories/1";
export const CATEGORY_REGISTRY_REL_PATH = ".pi/knowledge-categories.json";
export const MAX_CUSTOM_CATEGORIES = 40;
export const CATEGORY_SLUG_RE = /^[a-z0-9\u4e00-\u9fa5]+(?:-[a-z0-9\u4e00-\u9fa5]+)*$/u;
export const KNOWLEDGE_CATEGORIES = [
	"wiki",
	"paper",
	"method",
	"software",
	"dataset",
	"idea",
	"project",
	"run",
	"journal",
	"inbox",
] as const;

export type BuiltinKnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];
export const BUILTIN_CATEGORY_SET = new Set<string>(KNOWLEDGE_CATEGORIES);
export const CATEGORY_STOPWORDS = new Set(
	"note notes misc other temp tmp untitled archive general default".split(" "),
);

export interface VaultCategoryEntry {
	id: string;
	label: string;
	aliases: string[];
	folder?: string;
	builtIn?: boolean;
	createdBy: "builtin" | "user" | "ai";
	createdAt: string;
	pinned?: boolean;
}

export interface VaultCategoryRegistry {
	schema: typeof CATEGORY_REGISTRY_SCHEMA;
	version: 1;
	revision: number;
	updatedAt: string;
	categories: VaultCategoryEntry[];
}

export interface LoadedCategoryRegistry {
	registry: VaultCategoryRegistry;
	revision: number;
	warnings: string[];
	signature: string | null;
}

export class CategoryRegistryConflictError extends Error {
	readonly code = "CATEGORY_REGISTRY_CONFLICT";
	readonly expectedRevision: number;
	readonly actualRevision: number;
	constructor(expectedRevision: number, actualRevision: number) {
		super(
			`Category registry changed (expected revision ${expectedRevision}, actual ${actualRevision}); refresh and retry`,
		);
		this.name = "CategoryRegistryConflictError";
		this.expectedRevision = expectedRevision;
		this.actualRevision = actualRevision;
	}
}

export function normalizeCategoryToken(raw: string): string {
	const folded = raw
		.normalize("NFKC")
		.trim()
		.toLowerCase()
		.replaceAll(/[\s_/－—–]+/gu, "-")
		.replaceAll(/-+/g, "-")
		.replaceAll(/^-|-$/g, "");
	if (/^[a-z]+$/.test(folded) && folded.length > 3) {
		if (folded.endsWith("ies") && folded.length > 4) return `${folded.slice(0, -3)}y`;
		if (folded.endsWith("s") && !/(?:ss|us|is)$/.test(folded)) return folded.slice(0, -1);
	}
	return folded;
}

export function isValidDynamicCategorySlug(slug: string): boolean {
	return (
		slug.length >= 2 &&
		slug.length <= 32 &&
		CATEGORY_SLUG_RE.test(slug) &&
		!CATEGORY_STOPWORDS.has(slug) &&
		!/^\d+(?:-\d+)*$/.test(slug)
	);
}

export function normalizeFrontmatterCategory(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const slug = normalizeCategoryToken(raw);
	return isValidDynamicCategorySlug(slug) ? slug : undefined;
}

export function validateCategoryFolder(folder: unknown): string | undefined {
	if (folder === undefined || folder === null || folder === "") return undefined;
	if (typeof folder !== "string") throw new Error("Category folder must be a string");
	const cleaned = folder.trim().replaceAll(/\/+$/g, "");
	if (!cleaned) return undefined;
	if (isAbsolute(cleaned) || cleaned.includes("\\") || cleaned.startsWith("/") || cleaned.startsWith("."))
		throw new Error("Category folder must be a safe Vault-relative path");
	if (cleaned.split("/").some((part) => !part || part === "." || part === ".." || part.startsWith(".")))
		throw new Error("Category folder must not contain hidden or traversal segments");
	return cleaned;
}

export function normalizeAliases(aliases: readonly string[] | undefined, selfId?: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of aliases ?? []) {
		const token = normalizeCategoryToken(String(raw ?? ""));
		if (!token || token === selfId || seen.has(token)) continue;
		seen.add(token);
		out.push(token);
	}
	return out;
}

const BUILTIN_SYNONYMS: Record<BuiltinKnowledgeCategory, string> = {
	wiki: "wiki concept entity overview moc domain 综述 概念 实体 综述与概念",
	paper: "paper literature source reference article 文献 论文",
	method: "method protocol pipeline-step workflow assay lab-protocol 方法 流程 方法与流程",
	software: "software tool script module cli package 软件 工具 脚本 工具与脚本",
	dataset: "dataset data corpus benchmark 数据集",
	idea: "idea hypothesis hypotheses 想法 假设 想法与假设",
	project: "project claim evidence decision question artifact explainer result 课题 结论 证据 课题研究",
	run: "run run-result batch 计算批次",
	journal: "journal daily weekly log diary 40-journal 日记 周报 日记与周报",
	inbox: "inbox draft scratch 待整理",
};

export const BUILTIN_SYNONYM_MAP: ReadonlyMap<string, BuiltinKnowledgeCategory> = new Map(
	(Object.entries(BUILTIN_SYNONYMS) as [BuiltinKnowledgeCategory, string][]).flatMap(([id, words]) =>
		words.split(" ").map((word) => [normalizeCategoryToken(word), id] as const),
	),
);

export function defaultBuiltinEntries(): VaultCategoryEntry[] {
	return KNOWLEDGE_CATEGORIES.map((id) => ({
		id,
		label: "",
		aliases: [],
		builtIn: true,
		createdBy: "builtin",
		createdAt: "",
	}));
}

export function defaultCategoryRegistry(): VaultCategoryRegistry {
	return {
		schema: CATEGORY_REGISTRY_SCHEMA,
		version: 1,
		revision: 0,
		updatedAt: "",
		categories: defaultBuiltinEntries(),
	};
}

export function resolveRegistryCategory(raw: string, registry?: VaultCategoryRegistry): string | null {
	const token = normalizeCategoryToken(raw);
	if (!token) return null;
	for (const entry of registry?.categories ?? []) {
		if (entry.id === token || entry.aliases.includes(token)) return entry.id;
		if (entry.label && normalizeCategoryToken(entry.label) === token) return entry.id;
	}
	return BUILTIN_SYNONYM_MAP.get(token) ?? null;
}

export function matchRegistryFolder(notePath: string, registry?: VaultCategoryRegistry): string | null {
	if (!registry) return null;
	const lowerPath = notePath.toLowerCase();
	let best: { id: string; len: number } | null = null;
	for (const entry of registry.categories) {
		if (!entry.folder) continue;
		const prefix = `${entry.folder.toLowerCase()}/`;
		if (lowerPath.startsWith(prefix) && (!best || prefix.length > best.len))
			best = { id: entry.id, len: prefix.length };
	}
	return best?.id ?? null;
}

export function mergeWithBuiltins(rawEntries: readonly VaultCategoryEntry[]): VaultCategoryEntry[] {
	const byId = new Map(rawEntries.map((entry) => [entry.id, entry]));
	const merged: VaultCategoryEntry[] = defaultBuiltinEntries().map((seed) => {
		const ov = byId.get(seed.id);
		return ov
			? {
					...seed,
					label: ov.label,
					aliases: normalizeAliases(ov.aliases, seed.id),
					...(ov.folder ? { folder: ov.folder } : {}),
					...(ov.pinned !== undefined ? { pinned: ov.pinned } : {}),
					createdAt: ov.createdAt || "",
				}
			: seed;
	});
	for (const entry of rawEntries)
		if (!BUILTIN_CATEGORY_SET.has(entry.id))
			merged.push({ ...entry, builtIn: false, aliases: normalizeAliases(entry.aliases, entry.id) });
	return merged;
}

export function parseRegistryJson(text: string): VaultCategoryRegistry {
	const parsed = JSON.parse(text) as Record<string, unknown>;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("Category registry must be a JSON object");
	if (parsed.schema !== CATEGORY_REGISTRY_SCHEMA || parsed.version !== 1)
		throw new Error(`Unsupported category registry schema: ${String(parsed.schema)}`);
	if (typeof parsed.revision !== "number" || !Number.isInteger(parsed.revision) || parsed.revision < 0)
		throw new Error("Category registry revision must be a non-negative integer");
	if (!Array.isArray(parsed.categories)) throw new Error("Category registry categories must be an array");
	const seenIds = new Set<string>();
	const entries: VaultCategoryEntry[] = parsed.categories.map((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item))
			throw new Error("Category registry entry must be an object");
		const rec = item as Record<string, unknown>;
		if (typeof rec.id !== "string") throw new Error("Category registry entry id must be a string");
		const id = normalizeCategoryToken(rec.id);
		if (!BUILTIN_CATEGORY_SET.has(id) && !isValidDynamicCategorySlug(id))
			throw new Error(`Invalid category id in registry: ${rec.id}`);
		if (seenIds.has(id)) throw new Error(`Duplicate category id in registry: ${id}`);
		seenIds.add(id);
		if (
			rec.aliases !== undefined &&
			(!Array.isArray(rec.aliases) || rec.aliases.some((alias) => typeof alias !== "string"))
		)
			throw new Error(`Category registry aliases must be a string array for "${id}"`);
		const folder = validateCategoryFolder(rec.folder);
		const createdBy =
			rec.createdBy === "builtin" || rec.createdBy === "ai" || rec.createdBy === "user"
				? rec.createdBy
				: BUILTIN_CATEGORY_SET.has(id)
					? "builtin"
					: "user";
		return {
			id,
			label: typeof rec.label === "string" ? rec.label.trim() : "",
			aliases: Array.isArray(rec.aliases) ? normalizeAliases(rec.aliases as string[], id) : [],
			...(folder ? { folder } : {}),
			builtIn: BUILTIN_CATEGORY_SET.has(id),
			createdBy,
			createdAt: typeof rec.createdAt === "string" ? rec.createdAt : "",
			...(typeof rec.pinned === "boolean" ? { pinned: rec.pinned } : {}),
		};
	});
	return {
		schema: CATEGORY_REGISTRY_SCHEMA,
		version: 1,
		revision: parsed.revision,
		updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
		categories: mergeWithBuiltins(entries),
	};
}

export async function safeCategoryRegistryPath(vault: string) {
	const vaultReal = await realpath(vault);
	const dirPath = join(vaultReal, ".pi");
	const filePath = join(dirPath, "knowledge-categories.json");
	for (const candidate of [dirPath, filePath]) {
		try {
			const st = await lstat(candidate);
			if (st.isSymbolicLink()) throw new Error("Category registry does not follow symlinks");
			if (candidate === dirPath && !st.isDirectory())
				throw new Error("Category registry parent .pi must be a directory");
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
		}
	}
	const rel = relative(vaultReal, filePath);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
		throw new Error("Category registry path escapes the bound Vault");
	return { vaultReal, dirPath, filePath };
}

export async function readVaultCategoryRegistry(vault: string): Promise<LoadedCategoryRegistry> {
	const { filePath } = await safeCategoryRegistryPath(vault);
	let st: Awaited<ReturnType<typeof lstat>>;
	try {
		st = await lstat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
			return { registry: defaultCategoryRegistry(), revision: 0, warnings: [], signature: null };
		throw error;
	}
	if (st.isSymbolicLink() || !st.isFile()) throw new Error("Category registry must be a regular file");
	const raw = await readFile(filePath, "utf8");
	const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
	const signature = `${fileVersion(st)}:${digest}`;
	try {
		const registry = parseRegistryJson(raw);
		return { registry, revision: registry.revision, warnings: [], signature };
	} catch (error) {
		return {
			registry: defaultCategoryRegistry(),
			revision: 0,
			warnings: [`Corrupt category registry (${CATEGORY_REGISTRY_REL_PATH}): ${(error as Error).message}`],
			signature,
		};
	}
}

export function createRegistryTracker(reader?: () => Promise<LoadedCategoryRegistry>) {
	let loaded: LoadedCategoryRegistry = {
		registry: defaultCategoryRegistry(),
		revision: 0,
		warnings: [],
		signature: null,
	};
	return {
		current: () => loaded,
		async refresh(): Promise<LoadedCategoryRegistry> {
			if (reader) loaded = await reader();
			return loaded;
		},
	};
}

export function sectorAngleForCategory(category: string, knownAngles: Record<string, number>): number {
	if (Object.hasOwn(knownAngles, category)) return knownAngles[category] ?? 0;
	let hash = 2166136261;
	for (let i = 0; i < category.length; i++) hash = Math.imul(hash ^ category.charCodeAt(i), 16777619);
	return (((hash >>> 0) % 3600) / 3600) * Math.PI * 2;
}
