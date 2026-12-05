import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isInternalPackage } from "./internal-packages.mjs";
import { isMainModule } from "./is-main-module.mjs";

const referencesPluginApi = (packageJson) =>
	["dependencies", "devDependencies", "peerDependencies", "bundleDependencies"].some((field) =>
		JSON.stringify(packageJson[field] ?? {}).includes("@gyoungwe/plugin-api"),
	);

/** Every published package is a pure Pi extension (docs/PI-EXTENSION-CONVENTIONS.md). */
export function pureExtensionFailures(packageJson, label = packageJson.name) {
	const failures = [];
	if (referencesPluginApi(packageJson))
		failures.push("pure Pi extension must not reference @gyoungwe/plugin-api");
	if ((packageJson.files ?? []).includes("plugin.manifest.json"))
		failures.push("pure Pi extension must not publish plugin.manifest.json");
	const entries = packageJson.pi?.extensions ?? [];
	if (!entries.some((entry) => entry.endsWith(".readonly.mjs")))
		failures.push("pure Pi extension must list a dist/*.readonly.mjs entry in pi.extensions");
	return failures.map((message) => `${label}: ${message}`);
}

export async function checkPureExtensions(root = resolve(import.meta.dirname, "../packages")) {
	const failures = [];
	const packages = (await readdir(root, { withFileTypes: true })).filter(
		(entry) => entry.isDirectory() && !isInternalPackage(join(root, entry.name)),
	);
	for (const { name } of packages) {
		const packageJson = JSON.parse(await readFile(join(root, name, "package.json"), "utf8"));
		failures.push(...pureExtensionFailures(packageJson, name));
	}
	if (failures.length) throw new Error(failures.join("\n"));
	return packages.length;
}

if (isMainModule(import.meta.url)) console.log(`Pure Pi extensions checked: ${await checkPureExtensions()}`);
