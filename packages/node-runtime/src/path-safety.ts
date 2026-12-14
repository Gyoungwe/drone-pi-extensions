import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

const MAX_SYMLINK_DEPTH = 32;

export function isPathWithin(target: string, root: string): boolean {
	const resolvedTarget = process.platform === "win32" ? resolve(target).toLowerCase() : resolve(target);
	const resolvedRoot = process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
	if (resolvedTarget === resolvedRoot) return true;
	const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
	return resolvedTarget.startsWith(prefix);
}
export const isWithin = isPathWithin;

export function canonicalizePathSync(targetPath: string, depth = 0): string {
	if (depth > MAX_SYMLINK_DEPTH) throw new Error(`Too many symlink levels: ${targetPath}`);
	const resolved = resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(resolved) === resolved) throw error;
		const parent = canonicalizePathSync(dirname(resolved), depth);
		try {
			if (lstatSync(resolved).isSymbolicLink()) {
				return canonicalizePathSync(resolve(parent, readlinkSync(resolved)), depth + 1);
			}
		} catch (lstatError) {
			if ((lstatError as NodeJS.ErrnoException).code !== "ENOENT") throw lstatError;
		}
		return join(parent, basename(resolved));
	}
}

export async function canonicalizePath(targetPath: string, depth = 0): Promise<string> {
	if (depth > MAX_SYMLINK_DEPTH) throw new Error(`Too many symlink levels: ${targetPath}`);
	const resolved = resolve(targetPath);
	try {
		return await realpath(resolved);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(resolved) === resolved) throw error;
		const parent = await canonicalizePath(dirname(resolved), depth);
		try {
			if ((await lstat(resolved)).isSymbolicLink()) {
				return canonicalizePath(resolve(parent, await readlink(resolved)), depth + 1);
			}
		} catch (lstatError) {
			if ((lstatError as NodeJS.ErrnoException).code !== "ENOENT") throw lstatError;
		}
		return join(parent, basename(resolved));
	}
}

export function assertNoSymlinkEscapeSync(
	candidate: string,
	trustedRoot: string,
	label = "path",
	rootLabel = "trusted directory",
): void {
	if (!isPathWithin(candidate, trustedRoot)) throw new Error(`${label} must stay within the ${rootLabel}`);
	const canonicalRoot = canonicalizePathSync(trustedRoot);
	const canonicalCandidate = canonicalizePathSync(candidate);
	if (!isPathWithin(canonicalCandidate, canonicalRoot))
		throw new Error(`${label} traverses a symlink outside the ${rootLabel}`);
}

export function resolveTrustedPathSync(
	trustedRoot: string,
	rawPath: string,
	label = "path",
	rootLabel = "trusted directory",
): string {
	if (!rawPath || rawPath.includes("\u0000")) throw new Error(`${label} must be a non-empty string`);
	const candidate = resolve(trustedRoot, rawPath);
	assertNoSymlinkEscapeSync(candidate, trustedRoot, label, rootLabel);
	return candidate;
}

export async function assertNoSymlinkEscape(
	candidate: string,
	trustedRoot: string,
	label = "path",
	rootLabel = "trusted directory",
): Promise<void> {
	if (!isPathWithin(candidate, trustedRoot)) throw new Error(`${label} must stay within the ${rootLabel}`);
	const canonicalRoot = await canonicalizePath(trustedRoot);
	const canonicalCandidate = await canonicalizePath(candidate);
	if (!isPathWithin(canonicalCandidate, canonicalRoot))
		throw new Error(`${label} traverses a symlink outside the ${rootLabel}`);
}

export async function resolveTrustedPath(
	trustedRoot: string,
	rawPath: string,
	label = "path",
	rootLabel = "trusted directory",
): Promise<string> {
	if (!rawPath || rawPath.includes("\u0000")) throw new Error(`${label} must be a non-empty string`);
	const candidate = resolve(trustedRoot, rawPath);
	await assertNoSymlinkEscape(candidate, trustedRoot, label, rootLabel);
	return candidate;
}

export async function resolveTrustedDir(
	trustedRoot: string,
	rawDir: string,
	label = "dir",
	rootLabel = "trusted directory",
): Promise<string> {
	const candidate = await resolveTrustedPath(trustedRoot, rawDir, label, rootLabel);
	const canonicalRoot = await canonicalizePath(trustedRoot);
	const realDir = await realpath(candidate);
	if (!isPathWithin(realDir, canonicalRoot)) throw new Error(`${label} resolved outside the ${rootLabel}`);
	if (!(await stat(realDir)).isDirectory()) throw new Error(`${label} must be a directory`);
	return realDir;
}

function parseConfinedRelativeSegments(relPath: string, label: string): string[] {
	if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\u0000")) {
		throw new Error(`${label} path escapes trusted workspace`);
	}
	const segments = relPath.split("/").filter(Boolean);
	if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
		throw new Error(`${label} path escapes trusted workspace`);
	}
	return segments;
}

export interface SymlinkSegmentsOptions {
	readonly requireDirectory?: boolean;
	readonly mustExist?: boolean;
	readonly verifyRealpath?: boolean;
}

/** Reject any existing symlink segment along a confined relative path under `rootDir`. Returns true if all segments exist. */
export async function assertNoSymlinkSegments(
	rootDir: string,
	relPath: string,
	label = "path",
	options: SymlinkSegmentsOptions = {},
): Promise<boolean> {
	const trustedRoot = await realpath(rootDir).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return resolve(rootDir);
		throw error;
	});
	let cursor = trustedRoot;
	for (const seg of parseConfinedRelativeSegments(relPath, label)) {
		cursor = join(cursor, seg);
		try {
			const info = await lstat(cursor);
			if (info.isSymbolicLink()) {
				throw new Error(`Refusing to traverse symlink in ${label} path: ${cursor}`);
			}
			if (options.requireDirectory && !info.isDirectory()) {
				throw new Error(`${label} must be a directory: ${cursor}`);
			}
			if (options.verifyRealpath && !isPathWithin(await realpath(cursor), trustedRoot)) {
				throw new Error(`${label} path escapes trusted workspace: ${cursor}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				if (options.mustExist) throw new Error(`${label} not found: ${cursor}`);
				return false;
			}
			throw error;
		}
	}
	return true;
}

/** Reject if `filePath` exists and is a symbolic link (ENOENT is allowed). */
export async function assertNotSymlink(filePath: string, message?: string): Promise<void> {
	const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (info?.isSymbolicLink()) {
		throw new Error(message ?? `Refusing to read or write symlink path: ${basename(filePath)}`);
	}
}

/** Resolve an existing relative file without following any symlink segment, enforcing optional maxBytes. */
export async function resolveSafeRelativeFile(
	rootDir: string,
	relPath: string,
	options: { readonly label: string; readonly maxBytes?: number },
): Promise<string | null> {
	const segments = parseConfinedRelativeSegments(relPath, options.label);
	const trustedRoot = await realpath(rootDir);
	let cursor = trustedRoot;
	for (let i = 0; i < segments.length; i += 1) {
		cursor = join(cursor, segments[i] as string);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(cursor);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		if (info.isSymbolicLink())
			throw new Error(`Refusing to read symlink in ${options.label} path: ${cursor}`);
		if (i === segments.length - 1) {
			if (!info.isFile()) throw new Error(`${options.label} path must be a regular file: ${cursor}`);
			if (options.maxBytes !== undefined && info.size > options.maxBytes) {
				throw new Error(`${options.label} exceeds maximum size (${options.maxBytes} bytes)`);
			}
		} else if (!info.isDirectory()) {
			throw new Error(`${options.label} parent must be a directory: ${cursor}`);
		}
	}
	const realTarget = await realpath(cursor);
	if (!isPathWithin(realTarget, trustedRoot) || realTarget === trustedRoot) {
		throw new Error(`${options.label} path escapes trusted workspace`);
	}
	return realTarget;
}

/** Case-insensitive canonical workspace ID on macOS/Windows, exact path on POSIX. */
export function canonicalWorkspaceId(path: string): string {
	return process.platform === "darwin" || process.platform === "win32"
		? path.replaceAll("\\", "/").toLowerCase()
		: path;
}

/** Returns true if `path` is a real (non-symlink) directory, false on ENOENT, throws otherwise. */
export async function isRealDirectory(path: string, label = "State path"): Promise<boolean> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(`${label} is not a real directory: ${path}`);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export interface SelectNativeStateRootOptions {
	readonly projectDir: string;
	readonly legacyDir: string;
	readonly configured?: string;
	readonly label: string;
	readonly checkParents?: boolean;
}

/** Resolve configured root, else `<projectDir>`, falling back to `<legacyDir>` with `migrateTo` if present. */
export async function selectNativeStateRoot(
	options: SelectNativeStateRootOptions,
): Promise<{ root: string; explicit: boolean; migrateTo?: string }> {
	if (options.configured) {
		return { root: await realpath(options.configured), explicit: true };
	}
	if (options.checkParents) {
		await isRealDirectory(dirname(options.projectDir), options.label);
		if (
			!(await isRealDirectory(options.projectDir, options.label)) &&
			(await isRealDirectory(dirname(options.legacyDir), options.label)) &&
			(await isRealDirectory(options.legacyDir, options.label))
		) {
			return { root: options.legacyDir, explicit: false, migrateTo: options.projectDir };
		}
		return { root: options.projectDir, explicit: false };
	}
	if (
		!(await isRealDirectory(options.projectDir, options.label)) &&
		(await isRealDirectory(options.legacyDir, options.label))
	) {
		return { root: options.legacyDir, explicit: false, migrateTo: options.projectDir };
	}
	return { root: options.projectDir, explicit: false };
}
