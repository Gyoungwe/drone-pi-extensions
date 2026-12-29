import { createHash } from "node:crypto";
import { createReadStream, type Dirent, constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { assertNoSymlinkSegments } from "@gyoungwe/node-runtime/path-safety";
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

function isInsideRoot(canonicalRoot: string, target: string): boolean {
	const rel = relative(canonicalRoot, target);
	return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

async function hashFileStreaming(absPath: string): Promise<string> {
	return new Promise((resolveHash, rejectHash) => {
		const hash = createHash("sha256");
		const stream = createReadStream(absPath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", rejectHash);
		stream.on("end", () => resolveHash(hash.digest("hex")));
	});
}

async function hashFileBounded(absPath: string, sizeBytes: number): Promise<string> {
	const handle = await open(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const sliceLen = Math.min(BOUNDED_SLICE_BYTES, sizeBytes);
		const headBuf = Buffer.allocUnsafe(sliceLen);
		const tailBuf = Buffer.allocUnsafe(sliceLen);
		const headRead = await handle.read(headBuf, 0, sliceLen, 0);
		const tailRead = await handle.read(tailBuf, 0, sliceLen, Math.max(0, sizeBytes - sliceLen));
		const hash = createHash("sha256");
		hash.update(`bounded-v1\0${sizeBytes}\0`);
		hash.update(headBuf.subarray(0, headRead.bytesRead));
		hash.update(tailBuf.subarray(0, tailRead.bytesRead));
		return hash.digest("hex");
	} finally {
		await handle.close();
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
	if (!isInsideRoot(canonicalRoot, absPath)) {
		throw new Error(`Tracked file escapes workspace root: ${relPath}`);
	}
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(absPath);
	} catch {
		return null;
	}
	if (info.isSymbolicLink() || !info.isFile()) return null;
	const mode: FileDigestMode = info.size <= FULL_SHA256_MAX_BYTES ? "full_sha256" : "bounded_header";
	const digest =
		mode === "full_sha256" ? await hashFileStreaming(absPath) : await hashFileBounded(absPath, info.size);
	return {
		path: relPath,
		role,
		mode,
		digest,
		sizeBytes: info.size,
		mtimeMs: Math.trunc(info.mtimeMs),
		capturedAt: now,
	};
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
