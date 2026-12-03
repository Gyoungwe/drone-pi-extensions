#!/usr/bin/env node

// Assemble the aggregate package from the exact dependency versions declared
// by package.json. npm only includes bundleDependencies when real package
// directories exist below this package, so workspace symlinks must be copied
// into this private staging tree before publishing.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stageBundledPluginApi, verifyBundledPluginApi } from "../../../scripts/bundled-plugin-api.mjs";
import { pluginApiName, preparePluginApi } from "../../../scripts/prepare-plugin-api.mjs";

const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const packageJsonPath = join(packageRoot, "package.json");
const manifestPath = join(packageRoot, "plugin.manifest.json");
const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const checkOnly = process.argv.includes("--check");
const bundled = Object.keys(packageJson.dependencies || {}).filter((name) =>
	(packageJson.bundleDependencies || []).includes(name),
);
const bundledPlugins = bundled.filter((name) => name !== pluginApiName);

const fail = (message) => {
	throw new Error(`[research-suite build] ${message}`);
};

if (packageJson.name !== "@gyoungwe/research-suite") fail(`unexpected package name: ${packageJson.name}`);
if (manifest.id !== "drone-research-suite") fail("plugin.manifest id is incorrect");
if (manifest.version !== packageJson.version) fail("plugin.manifest version must match package.json");
if (manifest.drone?.pluginApi !== 1) fail("plugin.manifest drone.pluginApi must be 1");
if (manifest.drone?.resultContract !== "drone-result/v3")
	fail("plugin.manifest resultContract must be drone-result/v3");

const stagedRoot = join(packageRoot, "node_modules");
if (!checkOnly) {
	await rm(stagedRoot, { recursive: true, force: true });
	await stageBundledPluginApi(packageRoot);
	const copied = new Set([pluginApiName]);
	const copyDependency = async (name) => {
		if (copied.has(name)) return;
		copied.add(name);
		const source = join(workspaceRoot, "node_modules", name);
		const target = join(stagedRoot, name);
		if (!existsSync(source)) fail(`dependency ${name} is unavailable; run npm ci first`);
		await mkdir(join(target, ".."), { recursive: true });
		await cp(source, target, {
			recursive: true,
			dereference: true,
			filter: (path) => path !== join(source, "node_modules", pluginApiName),
		});
		const dependency = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
		for (const child of Object.keys(dependency.dependencies || {})) await copyDependency(child);
	};
	for (const name of bundledPlugins) await copyDependency(name);
} else {
	await verifyBundledPluginApi(packageRoot, await preparePluginApi());
}

const packageAt = (name) => join(stagedRoot, ...name.split("/"));
const readPackage = async (name) => {
	const path = join(packageAt(name), "package.json");
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") fail(`bundled dependency ${name} is missing; run npm run build`);
		throw error;
	}
};

for (const name of bundledPlugins) {
	const dependency = await readPackage(name);
	if (dependency.version !== packageJson.dependencies[name])
		fail(`${name} is ${dependency.version}; expected ${packageJson.dependencies[name]}`);
	if (existsSync(packageAt(name))) {
		const info = await stat(packageAt(name));
		if (!info.isDirectory()) fail(`${name} staging path is not a directory`);
	}
	for (const entry of dependency.pi?.extensions || []) {
		if (!existsSync(join(packageAt(name), entry))) fail(`${name} extension entry is missing: ${entry}`);
	}
}

// pi-knowledge 1.0 is a pure Pi extension: a full entry plus a read-only entry, no manifest or UI.
const knowledgePackage = await readPackage("@gyoungwe/pi-knowledge");
if (
	JSON.stringify(knowledgePackage.pi?.extensions) !==
	JSON.stringify(["./dist/index.mjs", "./dist/index.readonly.mjs"])
)
	fail("pi-knowledge must list its full and read-only entries");
if (!packageJson.pi.extensions.includes("./node_modules/@gyoungwe/pi-knowledge/dist/index.readonly.mjs"))
	fail("research-suite must load the pi-knowledge read-only entry");

const knowledgeSkills = await readdir(join(packageAt("@gyoungwe/pi-knowledge"), "skills"), {
	withFileTypes: true,
});
const researchSkills = await readdir(join(packageAt("@gyoungwe/pi-research"), "skills"), {
	withFileTypes: true,
});
const skillNames = (entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const knowledgeNames = skillNames(knowledgeSkills);
const researchNames = skillNames(researchSkills);
if (knowledgeNames.includes("research-workflow")) fail("pi-knowledge still bundles research-workflow");
if (!researchNames.includes("research-workflow")) fail("pi-research must provide research-workflow");
const overlap = knowledgeNames.filter((name) => researchNames.includes(name));
if (overlap.length) fail(`duplicate skills across bundled packages: ${overlap.join(", ")}`);

// Every bundled package contributes all of its own `pi.extensions` (pi-core and pi-knowledge 1.0 have a read-only entry too).
const expectedExtensions = [];
for (const name of bundledPlugins)
	for (const entry of (await readPackage(name)).pi?.extensions || [])
		expectedExtensions.push(`./node_modules/${name}/${entry.replace(/^\.\//u, "")}`);
if (JSON.stringify(manifest.entrypoints?.extensions) !== JSON.stringify(expectedExtensions))
	fail("manifest extensions do not match bundled package dependencies");
const expectedSkills = [
	"./node_modules/@gyoungwe/pi-knowledge/skills",
	"./node_modules/@gyoungwe/pi-research/skills",
];
if (JSON.stringify(manifest.entrypoints?.skills) !== JSON.stringify(expectedSkills))
	fail("manifest skills do not match bundled package dependencies");

const hash = createHash("sha256");
for (const name of bundled) {
	const dependency = await readFile(join(packageAt(name), "package.json"));
	hash.update(name).update("\0").update(dependency).update("\0");
}
const markerPath = join(packageRoot, "build-manifest.json");
const marker = {
	version: 1,
	generator: "packages/research-suite/scripts/build.mjs",
	packageVersion: packageJson.version,
	bundled,
	dependenciesSha256: hash.digest("hex"),
};
const current = existsSync(markerPath) ? JSON.parse(await readFile(markerPath, "utf8")) : null;
const serialized = `${JSON.stringify(marker, null, 2)}\n`;
if (checkOnly) {
	if (JSON.stringify(current) !== JSON.stringify(marker))
		fail("build-manifest.json is stale; run npm run build");
	console.log("research-suite package staging is up to date");
} else {
	await writeFile(markerPath, serialized);
	console.log("research-suite package staging is ready");
}
