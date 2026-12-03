import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** Real path of `path`, resolving through its nearest existing ancestor. */
function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
		return join(canonical(dirname(path)), basename(path));
	}
}

/**
 * The read-only entry writes only its index cache and writer leases, and only under the package
 * data directory. Both paths are resolved through symlinks before the check.
 */
export function assertInsideCacheRoot(root: string, target: string): string {
	const inside = relative(canonical(resolve(root)), canonical(resolve(target)));
	if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || resolve(inside) === inside)
		throw new Error(`pi-knowledge cache write outside ${root}: ${target}`);
	return target;
}
