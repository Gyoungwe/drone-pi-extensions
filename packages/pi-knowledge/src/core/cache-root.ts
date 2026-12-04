import { canonicalizePathSync, isPathWithin } from "@gyoungwe/node-runtime/path-safety";

/**
 * The read-only entry writes only its index cache and writer leases, and only under the package
 * data directory. Both paths are resolved through symlinks before the check.
 */
export function assertInsideCacheRoot(root: string, target: string): string {
	const canonRoot = canonicalizePathSync(root);
	const canonTarget = canonicalizePathSync(target);
	if (canonTarget === canonRoot || !isPathWithin(canonTarget, canonRoot))
		throw new Error(`pi-knowledge cache write outside ${root}: ${target}`);
	return target;
}
