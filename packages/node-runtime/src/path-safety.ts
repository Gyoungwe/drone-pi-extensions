import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

export function isPathWithin(target: string, root: string): boolean {
	return target === root || target.startsWith(`${root}${sep}`);
}
export const isWithin = isPathWithin;

export function canonicalizePathSync(targetPath: string): string {
	const resolved = resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(resolved) === resolved) throw error;
		return join(canonicalizePathSync(dirname(resolved)), basename(resolved));
	}
}

export async function assertNoSymlinkEscape(
	candidate: string,
	trustedRoot: string,
	label = "path",
	rootLabel = "trusted directory",
): Promise<void> {
	if (!isPathWithin(candidate, trustedRoot)) throw new Error(`${label} must stay within the ${rootLabel}`);
	let probe = candidate;
	while (true) {
		try {
			if (!isPathWithin(await realpath(probe), trustedRoot))
				throw new Error(`${label} traverses a symlink outside the ${rootLabel}`);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(probe);
			if (parent === probe) throw new Error(`Unable to resolve trusted ancestor for ${label}`);
			probe = parent;
		}
	}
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
	const realDir = await realpath(candidate);
	if (!isPathWithin(realDir, trustedRoot)) throw new Error(`${label} resolved outside the ${rootLabel}`);
	if (!(await stat(realDir)).isDirectory()) throw new Error(`${label} must be a directory`);
	return realDir;
}
