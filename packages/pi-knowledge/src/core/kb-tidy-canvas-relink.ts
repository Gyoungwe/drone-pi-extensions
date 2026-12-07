import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createTwoFilesPatch } from "diff";
import { assertSafeRelativePath, isPathSameOrInside } from "./kb-tidy-mode-b-paths.js";

export type CanvasNodeStatus = "relinked" | "unchanged" | "external-link" | "unresolved";

export interface CanvasRelinkEntry {
	nodeId: string;
	before: string;
	after: string;
	subpath?: string;
	status: CanvasNodeStatus;
}

export interface CanvasRelinkStats {
	totalNodes: number;
	totalFileNodes: number;
	relinked: number;
	unchanged: number;
	externalLink: number;
	unresolved: number;
}

export interface CanvasRelinkResult {
	path: string;
	text: string;
	changed: boolean;
	parseError?: string;
	stats: CanvasRelinkStats;
	entries: CanvasRelinkEntry[];
	diff: string;
}

export interface CanvasRelinkOptions {
	/** Source vault root used to build `file://` URLs for unmigrated external files. */
	sourceVaultRoot?: string;
	/** Returns true when an unmigrated vault-relative path exists in the source vault/compute dir. */
	isExternalFile?: (relPath: string) => boolean;
}

interface CanvasNodeRecord {
	id?: unknown;
	type?: unknown;
	file?: unknown;
	subpath?: unknown;
	[key: string]: unknown;
}

interface CanvasDocument {
	nodes?: unknown;
	edges?: unknown;
	[key: string]: unknown;
}

function normalizeRelPath(raw: string): string {
	return raw.replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/u, "");
}

function buildCaseIndex(pathMap: ReadonlyMap<string, string>): Map<string, string> {
	const index = new Map<string, string>();
	for (const [from, to] of pathMap) {
		index.set(normalizeRelPath(from).toLowerCase(), to);
	}
	return index;
}

function resolveMapped(
	normalized: string,
	pathMap: ReadonlyMap<string, string>,
	lowerMap: ReadonlyMap<string, string>,
): string | null {
	const exact = pathMap.get(normalized);
	if (exact !== undefined) return exact;
	const lower = lowerMap.get(normalized.toLowerCase());
	if (lower !== undefined) return lower;
	if (!normalized.endsWith(".md")) {
		const withMd = pathMap.get(`${normalized}.md`) ?? lowerMap.get(`${normalized.toLowerCase()}.md`);
		if (withMd !== undefined) return withMd;
	}
	return null;
}

function emptyStats(): CanvasRelinkStats {
	return {
		totalNodes: 0,
		totalFileNodes: 0,
		relinked: 0,
		unchanged: 0,
		externalLink: 0,
		unresolved: 0,
	};
}

function safeExternalFileUrl(sourceVaultRoot: string, normalized: string): string | null {
	try {
		const safeRel = assertSafeRelativePath(normalized, "canvasFile");
		const rootAbs = resolve(sourceVaultRoot);
		const targetAbs = resolve(rootAbs, safeRel);
		if (!isPathSameOrInside(rootAbs, targetAbs)) return null;
		return pathToFileURL(targetAbs).href;
	} catch {
		return null;
	}
}

function relinkCanvasNode(
	node: CanvasNodeRecord,
	stats: CanvasRelinkStats,
	entries: CanvasRelinkEntry[],
	pathMap: ReadonlyMap<string, string>,
	lowerMap: ReadonlyMap<string, string>,
	options: CanvasRelinkOptions,
): boolean {
	stats.totalFileNodes++;
	const before = node.file as string;
	const nodeId = typeof node.id === "string" ? node.id : `node-${stats.totalFileNodes}`;
	const subpath = typeof node.subpath === "string" ? node.subpath : undefined;

	if (/^[a-z][a-z0-9+.-]*:/iu.test(before)) {
		stats.unchanged++;
		entries.push({ nodeId, before, after: before, ...(subpath ? { subpath } : {}), status: "unchanged" });
		return false;
	}

	const normalized = normalizeRelPath(before);
	const mapped = resolveMapped(normalized, pathMap, lowerMap);
	if (mapped !== null) {
		if (mapped === before) {
			stats.unchanged++;
			entries.push({ nodeId, before, after: before, ...(subpath ? { subpath } : {}), status: "unchanged" });
			return false;
		}
		node.file = mapped;
		stats.relinked++;
		entries.push({ nodeId, before, after: mapped, ...(subpath ? { subpath } : {}), status: "relinked" });
		return true;
	}

	if (options.sourceVaultRoot && options.isExternalFile?.(normalized)) {
		const fileUrl = safeExternalFileUrl(options.sourceVaultRoot, normalized);
		if (fileUrl) {
			node.file = fileUrl;
			stats.externalLink++;
			entries.push({
				nodeId,
				before,
				after: fileUrl,
				...(subpath ? { subpath } : {}),
				status: "external-link",
			});
			return true;
		}
	}

	stats.unresolved++;
	entries.push({ nodeId, before, after: before, ...(subpath ? { subpath } : {}), status: "unresolved" });
	return false;
}

/**
 * Deterministically relinks JSON Canvas 1.0 `type === "file"` nodes according to `pathMap`.
 * Preserves `subpath`, coordinates, dimensions, colors, `text`, `group`, `edges`, and all
 * unknown fields untouched. Targets outside the migrated vault are converted to `file://`
 * links when confirmed as external files, or marked `unresolved` for user review.
 */
export function relinkCanvas(
	canvasPath: string,
	rawJson: string,
	pathMap: ReadonlyMap<string, string>,
	options: CanvasRelinkOptions = {},
): CanvasRelinkResult {
	let doc: CanvasDocument;
	try {
		const parsed: unknown = JSON.parse(rawJson);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {
				path: canvasPath,
				text: rawJson,
				changed: false,
				parseError: "Canvas root is not a JSON object",
				stats: emptyStats(),
				entries: [],
				diff: "",
			};
		}
		doc = parsed as CanvasDocument;
	} catch (error) {
		return {
			path: canvasPath,
			text: rawJson,
			changed: false,
			parseError: (error as Error).message,
			stats: emptyStats(),
			entries: [],
			diff: "",
		};
	}

	const stats = emptyStats();
	const entries: CanvasRelinkEntry[] = [];
	if (!Array.isArray(doc.nodes)) {
		return { path: canvasPath, text: rawJson, changed: false, stats, entries, diff: "" };
	}

	const lowerMap = buildCaseIndex(pathMap);
	stats.totalNodes = doc.nodes.length;
	let changed = false;

	for (const rawNode of doc.nodes) {
		if (!rawNode || typeof rawNode !== "object") continue;
		const node = rawNode as CanvasNodeRecord;
		if (node.type !== "file" || typeof node.file !== "string") continue;
		if (relinkCanvasNode(node, stats, entries, pathMap, lowerMap, options)) changed = true;
	}

	if (!changed) {
		return { path: canvasPath, text: rawJson, changed: false, stats, entries, diff: "" };
	}

	const nextText = `${JSON.stringify(doc, null, 2)}\n`;
	const diff = createTwoFilesPatch(canvasPath, canvasPath, rawJson, nextText, "", "", { context: 2 });
	return { path: canvasPath, text: nextText, changed: true, stats, entries, diff };
}
