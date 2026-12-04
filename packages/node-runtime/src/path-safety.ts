import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

const MAX_SYMLINK_DEPTH = 32;

export function isPathWithin(target: string, root: string): boolean {
	const resolvedTarget = resolve(target);
	const resolvedRoot = resolve(root);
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

async function canonicalizePath(targetPath: string, depth = 0): Promise<string> {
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
