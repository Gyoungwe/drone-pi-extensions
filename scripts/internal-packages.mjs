import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** `private` workspace packages are internal code inlined into extension bundles; they ship no manifest. */
export function isInternalPackage(packageRoot) {
	const path = join(packageRoot, "package.json");
	return existsSync(path) && JSON.parse(readFileSync(path, "utf8")).private === true;
}
