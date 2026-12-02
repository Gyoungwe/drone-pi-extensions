// Load every `pi.extensions` entry of a pure Pi extension package together through
// Pi's real resource loader, the way plain Pi loads an installed package by default.
// Asserts the two rules of docs/PI-EXTENSION-CONVENTIONS.md §5: loading all entries
// together reports no diagnostics (detectExtensionConflicts), and every tool a
// `.readonly` entry registers declares `annotations.readOnlyHint: true`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function loadPiPackage(packageDir, workDir) {
	const packageJson = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
	const entries = packageJson.pi?.extensions ?? [];
	assert(entries.length > 0, `${packageJson.name} declares no pi.extensions`);
	assert(
		entries.some((entry) => entry.endsWith(".readonly.mjs")),
		`${packageJson.name} has no read-only entry`,
	);
	const paths = entries.map((entry) => resolve(packageDir, entry));
	const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const loader = new DefaultResourceLoader({
		cwd: workDir,
		agentDir: join(workDir, "agent"),
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		additionalExtensionPaths: paths,
	});
	await loader.reload();
	const { extensions, errors } = loader.getExtensions();
	assert.deepEqual(errors, [], JSON.stringify(errors));
	const loaded = paths.map((path) => {
		const extension = extensions.find((item) => item.path === path);
		assert(extension, `${path} was not discovered by the Pi loader`);
		return extension;
	});
	for (const extension of loaded.filter((item) => item.path.endsWith(".readonly.mjs")))
		for (const [name, tool] of extension.tools)
			assert.equal(tool.definition.annotations?.readOnlyHint, true, `${name} must set readOnlyHint`);
	return { packageJson, tools: loaded.flatMap((extension) => [...extension.tools.values()]) };
}
