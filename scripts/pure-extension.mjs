import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

const referencesPluginApi = (packageJson) =>
	["dependencies", "devDependencies", "peerDependencies", "bundleDependencies"].some((field) =>
		JSON.stringify(packageJson[field] ?? {}).includes("@gyoungwe/plugin-api"),
	);

/**
 * Packages converted to pure Pi extensions (docs/PI-EXTENSION-CONVENTIONS.md) ship no manifest.
 * `bundledNeedPluginApi`: an aggregate (research-suite) still carries the Plugin API for a bundled
 * package that has not been converted yet (T735, T738); drop it with the last of them.
 */
export function pureExtensionFailures(
	packageJson,
	label = packageJson.name,
	{ bundledNeedPluginApi = false } = {},
) {
	const failures = [];
	if (referencesPluginApi(packageJson) && !bundledNeedPluginApi)
		failures.push("pure Pi extension must not reference @gyoungwe/plugin-api");
	if ((packageJson.files ?? []).includes("plugin.manifest.json"))
		failures.push("pure Pi extension must not publish plugin.manifest.json");
	const entries = packageJson.pi?.extensions ?? [];
	if (!entries.some((entry) => /\.readonly\.mjs$/u.test(entry)))
		failures.push("pure Pi extension must list a dist/*.readonly.mjs entry in pi.extensions");
	return failures.map((message) => `${label}: ${message}`);
}

/** Whether a bundled workspace package (packages/<name without scope>) still depends on the Plugin API. */
async function bundledNeedPluginApi(packageRoot, packageJson) {
	for (const name of packageJson.bundleDependencies ?? []) {
		const sibling = join(packageRoot, "..", name.split("/").pop(), "package.json");
		if (existsSync(sibling) && referencesPluginApi(JSON.parse(await readFile(sibling, "utf8")))) return true;
	}
	return false;
}

/** Validate the plugin manifest when the package still has one, else the pure extension rules. */
export async function packageFailures(packageRoot, packageJson, validateManifest) {
	const manifestPath = join(packageRoot, "plugin.manifest.json");
	if (!existsSync(manifestPath))
		return pureExtensionFailures(packageJson, basename(packageRoot), {
			bundledNeedPluginApi: await bundledNeedPluginApi(packageRoot, packageJson),
		});
	return validateManifest(JSON.parse(await readFile(manifestPath, "utf8")));
}
