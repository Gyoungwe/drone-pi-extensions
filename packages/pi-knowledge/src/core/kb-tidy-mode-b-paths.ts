import { realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const WINDOWS_DRIVE = /^[a-zA-Z]:/u;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

function isCaseInsensitivePlatform(): boolean {
	return process.platform === "darwin" || process.platform === "win32";
}

function normalizeForCompare(absPath: string): string {
	const resolved = resolve(absPath);
	return isCaseInsensitivePlatform() ? resolved.toLowerCase() : resolved;
}

/** True when `child` equals `parent` or resides inside `parent` (safe against `..foo` and macOS case). */
export function isPathSameOrInside(parent: string, child: string): boolean {
	const p = normalizeForCompare(parent);
	const c = normalizeForCompare(child);
	const rel = relative(p, c);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolves the nearest existing ancestor via `realpathSync` and appends any not-yet-created tail segments. */
export function canonicalizeNearestExisting(absPath: string): string {
	const resolved = resolve(absPath);
	const tail: string[] = [];
	let current = resolved;
	for (;;) {
		try {
			const real = realpathSync(current);
			return tail.length > 0 ? join(real, ...tail.reverse()) : real;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return resolved;
			const parent = dirname(current);
			if (parent === current) return resolved;
			tail.push(current.slice(parent.length).replace(/^[\\/]+/u, ""));
			current = parent;
		}
	}
}

export function assertAbsolutePath(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "" || value.includes("\0") || !isAbsolute(value)) {
		throw new Error(`${field} must be a non-empty absolute path`);
	}
	return resolve(value);
}

/** Validates Mode B source & target vault roots: non-empty absolute, distinct, non-nested (incl. case & symlinks). */
export function validateModeBPaths(
	sourceVaultRoot: unknown,
	targetVaultRoot: unknown,
): { source: string; target: string } {
	const source = assertAbsolutePath(sourceVaultRoot, "sourceVaultRoot");
	const target = assertAbsolutePath(targetVaultRoot, "targetVaultRoot");
	const sourceReal = canonicalizeNearestExisting(source);
	const targetReal = canonicalizeNearestExisting(target);
	const overlapsLogical = isPathSameOrInside(source, target) || isPathSameOrInside(target, source);
	const overlapsReal =
		isPathSameOrInside(sourceReal, targetReal) || isPathSameOrInside(targetReal, sourceReal);
	if (overlapsLogical || overlapsReal) {
		throw new Error(
			"Mode B targetVaultRoot must be distinct from and outside sourceVaultRoot (source is strictly read-only)",
		);
	}
	return { source, target };
}

/** Validates a vault-relative path, strictly rejecting absolute paths, drive letters, `..`, `.`, and NUL bytes. */
export function assertSafeRelativePath(
	value: unknown,
	field: string,
	options: { allowEmpty?: boolean } = {},
): string {
	if (typeof value !== "string" || value.includes("\0")) {
		throw new Error(`${field} must be a valid relative path`);
	}
	const trimmed = value.trim();
	if (trimmed === "") {
		if (options.allowEmpty) return "";
		throw new Error(`${field} must be a non-empty relative path`);
	}
	if (
		isAbsolute(trimmed) ||
		trimmed.startsWith("/") ||
		trimmed.startsWith("\\") ||
		WINDOWS_DRIVE.test(trimmed)
	) {
		throw new Error(`${field} must be a relative path (absolute paths are forbidden): ${value}`);
	}
	const parts = trimmed.split(/[\\/]+/u).filter((part, idx, arr) => !(idx === arr.length - 1 && part === ""));
	if (parts.length === 0) {
		if (options.allowEmpty) return "";
		throw new Error(`${field} must be a non-empty relative path`);
	}
	for (const part of parts) {
		if (part === "" || part === "." || part === "..") {
			throw new Error(`${field} contains forbidden path traversal segment: ${value}`);
		}
	}
	return parts.join("/");
}

/** Validates a single-segment slug or project identifier (no path separators, traversal, or absolute paths). */
export function assertSafeSlugValue(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
		throw new Error(`${field} must be a non-empty slug`);
	}
	const trimmed = value.trim();
	if (
		isAbsolute(trimmed) ||
		WINDOWS_DRIVE.test(trimmed) ||
		trimmed.includes("/") ||
		trimmed.includes("\\") ||
		trimmed.includes("..")
	) {
		throw new Error(`${field} must not contain path separators or traversal: ${value}`);
	}
	return trimmed;
}

/** Validates an opaque store identifier such as a Mode B `batchId`. */
export function assertSafeIdentifier(value: unknown, field: string): string {
	if (typeof value !== "string" || !SAFE_ID.test(value)) {
		throw new Error(`${field} must be a safe identifier`);
	}
	return value;
}

/**
 * Resolves `relPath` inside canonical `sourceRootReal`, rejecting symlinks or realpath escapes.
 * Returns `null` if any segment is a symlink, missing, wrong type, or resolves outside `sourceRootReal`.
 */
export async function resolveContainedSourcePath(
	sourceRootReal: string,
	relPath: string,
	options: { expectDir?: boolean; expectFile?: boolean } = {},
): Promise<string | null> {
	const safeRel = relPath === "" ? "" : assertSafeRelativePath(relPath, "sourceRelPath");
	const parts = safeRel ? safeRel.split("/") : [];
	let current = sourceRootReal;
	for (const part of parts) {
		current = join(current, part);
		const info = await lstat(current).catch(() => null);
		if (!info || info.isSymbolicLink()) return null;
	}
	const finalInfo = await lstat(current).catch(() => null);
	if (!finalInfo || finalInfo.isSymbolicLink()) return null;
	if (options.expectDir && !finalInfo.isDirectory()) return null;
	if (options.expectFile && !finalInfo.isFile()) return null;
	const finalReal = await realpath(current).catch(() => null);
	if (!finalReal || !isPathSameOrInside(sourceRootReal, finalReal)) return null;
	return finalReal;
}

/**
 * Validates that `relPath` under canonical `targetRootReal` has no traversal, no symlink ancestors,
 * and (if it already exists) is not a symlink itself. Throws on any containment or symlink violation.
 */
export async function assertContainedTargetPath(
	targetRootReal: string,
	relPath: string,
	field = "targetRelPath",
): Promise<string> {
	const safeRel = assertSafeRelativePath(relPath, field);
	const parts = safeRel.split("/");
	let current = targetRootReal;
	for (const part of parts) {
		current = join(current, part);
		const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!info) break;
		if (info.isSymbolicLink()) {
			throw new Error(`Refusing to access symlink inside targetVaultRoot: ${safeRel}`);
		}
		const stepReal = await realpath(current);
		if (!isPathSameOrInside(targetRootReal, stepReal)) {
			throw new Error(`Path escapes targetVaultRoot: ${safeRel}`);
		}
	}
	const full = join(targetRootReal, ...parts);
	if (!isPathSameOrInside(targetRootReal, full)) {
		throw new Error(`Path escapes targetVaultRoot: ${safeRel}`);
	}
	return full;
}
