import { createHash } from "node:crypto";
import { type Dirent, constants as fsConstants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertNoSymlinkSegments, isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { validateLedgerRelativePath } from "./research-ledger-schema.js";
import type {
	FileDigestMode,
	FileFreshnessStatus,
	TrackedFileDigest,
	TrackedFileRole,
} from "./research-ledger-types.js";

export const FULL_SHA256_MAX_BYTES = 8 * 1024 * 1024;
export const BOUNDED_SLICE_BYTES = 64 * 1024;
export const MAX_MANIFEST_FILES = 32;

const METADATA_SCAN_ROOTS = ["", "00_raw_data", "data", "raw", "metadata"] as const;
const METADATA_FILE_RE =
	/(?:metadata|sample[_-]?sheet|clinical|pheno|coldata|design|cohort|manifest).*\.(?:csv|tsv|xlsx|xls|txt|json)$/i;
const SKIP_DIR_NAMES = new Set([".git", ".pi", "node_modules"]);
const SKIP_RESULTS_TMP_RE = /^results\/tmp/i;

async function readSlice(handle: FileHandle, length: number, position: number): Promise<Buffer> {
	const buf = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buf, offset, length - offset, position + offset);
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	return buf.subarray(0, offset);
}

/** Hash at most `maxBytes` bytes from handle; returns null if file grew past `maxBytes`. */
async function hashHandleFull(handle: FileHandle, maxBytes: number): Promise<string | null> {
	const hash = createHash("sha256");
	const chunk = Buffer.allocUnsafe(BOUNDED_SLICE_BYTES);
	let position = 0;
	while (position < maxBytes) {
		const toRead = Math.min(chunk.length, maxBytes - position);
		const { bytesRead } = await handle.read(chunk, 0, toRead, position);
		if (bytesRead === 0) break;
		position += bytesRead;
		hash.update(chunk.subarray(0, bytesRead));
	}
	const postInfo = await handle.stat();
	if (postInfo.size > maxBytes) return null;
	return hash.digest("hex");
}

async function hashHandleBounded(handle: FileHandle, sizeBytes: number): Promise<string> {
	const sliceLen = Math.min(BOUNDED_SLICE_BYTES, sizeBytes);
	const head = await readSlice(handle, sliceLen, 0);
	const tail = await readSlice(handle, sliceLen, Math.max(0, sizeBytes - sliceLen));
	const hash = createHash("sha256");
	hash.update(`bounded-v1\0${sizeBytes}\0`);
	hash.update(head);
	hash.update(tail);
	return hash.digest("hex");
}

async function verifyNoSymlinkPathAndGetLeafStat(canonicalRoot: string, relPath: string): Promise<Stats> {
	let current = canonicalRoot;
	let leafStat: Stats | undefined;
	for (const seg of relPath.split("/")) {
		current = join(current, seg);
		if (!isPathWithin(current, canonicalRoot) || current === canonicalRoot) {
			throw new Error(`Tracked file resolves outside workspace root: ${relPath}`);
		}
		const st = await lstat(current);
		if (st.isSymbolicLink()) {
			throw new Error(`Tracked file path contains symlink segment: ${relPath}`);
		}
		leafStat = st;
	}
	if (!leafStat) throw new Error(`Tracked file path is empty: ${relPath}`);
	return leafStat;
}

async function openVerifiedRegularHandle(
	canonicalRoot: string,
	absPath: string,
	relPath: string,
): Promise<{ readonly handle: FileHandle; readonly info: Stats } | null> {
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	let handle: FileHandle;
	try {
		handle = await open(absPath, flags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) {
			await handle.close();
			return null;
		}
		const pathStat = await verifyNoSymlinkPathAndGetLeafStat(canonicalRoot, relPath);
		if (!pathStat.isFile() || info.dev !== pathStat.dev || info.ino !== pathStat.ino) {
			throw new Error(`Tracked file identity changed during open: ${relPath}`);
		}
		return { handle, info };
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/** Compute bounded hybrid SHA-256 digest for a workspace-relative file. Returns null if missing. */
export async function computeTrackedFileDigest(
	cwd: string,
	rawRelPath: string,
	role: TrackedFileRole,
	now = new Date().toISOString(),
): Promise<TrackedFileDigest | null> {
	const relPath = validateLedgerRelativePath(rawRelPath, "trackedFilePath");
	await assertNoSymlinkSegments(cwd, relPath, "tracked file");
	const canonicalRoot = await realpath(cwd);
	const absPath = resolve(canonicalRoot, relPath);
	if (!isPathWithin(absPath, canonicalRoot) || absPath === canonicalRoot) {
		throw new Error(`Tracked file escapes workspace root: ${relPath}`);
	}
	const opened = await openVerifiedRegularHandle(canonicalRoot, absPath, relPath);
	if (!opened) return null;
	const { handle, info } = opened;
	try {
		const mode: FileDigestMode = info.size <= FULL_SHA256_MAX_BYTES ? "full_sha256" : "bounded_header";
		const digest =
			mode === "full_sha256"
				? await hashHandleFull(handle, FULL_SHA256_MAX_BYTES)
				: await hashHandleBounded(handle, info.size);
		if (digest === null) return null;
		return {
			path: relPath,
			role,
			mode,
			digest,
			sizeBytes: info.size,
			mtimeMs: Math.trunc(info.mtimeMs),
			capturedAt: now,
		};
	} finally {
		await handle.close();
	}
}

/** Collect bounded digests for a list of workspace-relative file entries. */
export async function collectTrackedDigests(
	cwd: string,
	entries: ReadonlyArray<{ readonly path: string; readonly role: TrackedFileRole }>,
	now = new Date().toISOString(),
): Promise<{
	readonly trackedFiles: readonly TrackedFileDigest[];
	readonly fileFreshness: FileFreshnessStatus;
}> {
	if (entries.length === 0) return { trackedFiles: [], fileFreshness: "untracked" };
	const seen = new Set<string>();
	const trackedFiles: TrackedFileDigest[] = [];
	let missingCount = 0;
	for (const entry of entries) {
		if (seen.has(entry.path)) continue;
		seen.add(entry.path);
		const digest = await computeTrackedFileDigest(cwd, entry.path, entry.role, now).catch(() => null);
		if (digest) trackedFiles.push(digest);
		else missingCount += 1;
	}
	return { trackedFiles, fileFreshness: missingCount > 0 ? "missing_file" : "fresh" };
}

/** Compute canonical SHA-256 over a set of tracked file digests. */
export function computeManifestHash(files: readonly TrackedFileDigest[]): string {
	const canonical = [...files]
		.sort((a, b) => a.path.localeCompare(b.path))
		.map((f) => `${f.path}\0${f.mode}\0${f.digest}`)
		.join("\n");
	return createHash("sha256").update(canonical).digest("hex");
}

async function scanDirDepth(
	rootAbs: string,
	relDir: string,
	depth: number,
	maxDepth: number,
	found: Set<string>,
	maxFiles: number,
): Promise<void> {
	if (depth > maxDepth || found.size >= maxFiles) return;
	let entries: Dirent[];
	try {
		entries = await readdir(relDir ? join(rootAbs, relDir) : rootAbs, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (found.size >= maxFiles) return;
		if (entry.isSymbolicLink()) continue;
		const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			if (!SKIP_DIR_NAMES.has(entry.name) && !SKIP_RESULTS_TMP_RE.test(relPath) && depth < maxDepth) {
				await scanDirDepth(rootAbs, relPath, depth + 1, maxDepth, found, maxFiles);
			}
			continue;
		}
		if (entry.isFile() && METADATA_FILE_RE.test(entry.name)) found.add(relPath);
	}
}

/** Deterministic bounded metadata-table scanner (depth <= 2 across standard roots, max 32 files). */
export async function scanMetadataTablePaths(
	cwd: string,
	maxFiles = MAX_MANIFEST_FILES,
): Promise<readonly string[]> {
	let canonicalRoot: string;
	try {
		canonicalRoot = await realpath(cwd);
	} catch {
		return [];
	}
	const found = new Set<string>();
	for (const sub of METADATA_SCAN_ROOTS) {
		if (found.size >= maxFiles) break;
		if (sub) {
			try {
				const st = await lstat(join(canonicalRoot, sub));
				if (st.isSymbolicLink() || !st.isDirectory()) continue;
			} catch {
				continue;
			}
		}
		await scanDirDepth(canonicalRoot, sub, 0, 2, found, maxFiles);
	}
	return [...found].sort((a, b) => a.localeCompare(b)).slice(0, maxFiles);
}
