import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** Packages converted to pure Pi extensions (docs/PI-EXTENSION-CONVENTIONS.md) ship no manifest. */
export function pureExtensionFailures(packageJson, label = packageJson.name) {
	const failures = [];
	const references = ["dependencies", "devDependencies", "peerDependencies", "bundleDependencies"].some(
		(field) => JSON.stringify(packageJson[field] ?? {}).includes("@gyoungwe/plugin-api"),
	);
	if (references) failures.push("pure Pi extension must not reference @gyoungwe/plugin-api");
	if ((packageJson.files ?? []).includes("plugin.manifest.json"))
		failures.push("pure Pi extension must not publish plugin.manifest.json");
	const entries = packageJson.pi?.extensions ?? [];
	if (!entries.some((entry) => /\.readonly\.mjs$/u.test(entry)))
		failures.push("pure Pi extension must list a dist/*.readonly.mjs entry in pi.extensions");
	return failures.map((message) => `${label}: ${message}`);
}

/** Validate the plugin manifest when the package still has one, else the pure extension rules. */
export async function packageFailures(packageRoot, packageJson, validateManifest) {
	const manifestPath = join(packageRoot, "plugin.manifest.json");
	if (!existsSync(manifestPath)) return pureExtensionFailures(packageJson, basename(packageRoot));
	return validateManifest(JSON.parse(await readFile(manifestPath, "utf8")));
}
