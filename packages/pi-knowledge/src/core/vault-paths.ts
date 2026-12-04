import { resolve } from "node:path";
import { canonicalizePathSync, isPathWithin } from "@gyoungwe/node-runtime/path-safety";

export function containsPath(root: string, target: string): boolean {
	return isPathWithin(resolve(target), resolve(root));
}

/** Resolve a Vault-relative destination without following it outside Vault. */
export async function containedVaultFile(root: string, path: string): Promise<string> {
	const vault = resolve(root);
	const target = resolve(vault, path);
	if (!containsPath(vault, target) || !containsPath(vault, canonicalizePathSync(target)))
		throw new Error("Path must stay inside Vault");
	return target;
}
