import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function containsPath(root: string, target: string): boolean {
	const relativePath = relative(root, target);
	return (
		relativePath === "" ||
		(!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`))
	);
}

async function canonicalPath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
		return join(await canonicalPath(dirname(path)), basename(path));
	}
}

/** Resolve a Vault-relative destination without following it outside Vault. */
export async function containedVaultFile(root: string, path: string): Promise<string> {
	const vault = resolve(root);
	const target = resolve(vault, path);
	if (!containsPath(vault, target) || !containsPath(vault, await canonicalPath(target)))
		throw new Error("Path must stay inside Vault");
	return target;
}
