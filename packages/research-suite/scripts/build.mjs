#!/usr/bin/env node

// Assemble the aggregate package from the exact dependency versions declared
// by package.json. npm only includes bundleDependencies when real package
// directories exist below this package, so workspace symlinks must be copied
// into this private staging tree before publishing.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const packageJsonPath = join(packageRoot, "package.json");
const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
const checkOnly = process.argv.includes("--check");
const bundled = Object.keys(packageJson.dependencies || {}).filter((name) =>
	(packageJson.bundleDependencies || []).includes(name),
);

const fail = (message) => {
	throw new Error(`[research-suite build] ${message}`);
};

if (packageJson.name !== "@gyoungwe/research-suite") fail(`unexpected package name: ${packageJson.name}`);

const stagedRoot = join(packageRoot, "node_modules");
if (!checkOnly) {
	await rm(stagedRoot, { recursive: true, force: true });
	const copied = new Set();
	const hoisted = join(workspaceRoot, "node_modules");
	// Node resolution: a version nested below a dependent wins over the hoisted one, and `cp` of the
	// dependent already copied it, so only hoisted packages are copied on their own.
	const resolveFrom = (name, from) => {
		for (let dir = from; dir.startsWith(hoisted); dir = dirname(dir))
			if (existsSync(join(dir, "node_modules", name))) return join(dir, "node_modules", name);
		return existsSync(join(hoisted, name)) ? join(hoisted, name) : undefined;
	};
	const copyDependency = async (name, from = workspaceRoot) => {
		const source = resolveFrom(name, from) ?? fail(`dependency ${name} is unavailable; run npm ci first`);
		if (copied.has(source)) return;
		copied.add(source);
		if (source === join(hoisted, name)) {
			const target = join(stagedRoot, name);
			await mkdir(join(target, ".."), { recursive: true });
			await cp(source, target, { recursive: true, dereference: true });
		}
		const dependency = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
		for (const child of Object.keys(dependency.dependencies || {})) await copyDependency(child, source);
	};
	for (const name of bundled) await copyDependency(name);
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

for (const name of bundled) {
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

// The suite loads every entry each bundled package lists, full and read-only alike, in package order.
const expectedExtensions = [];
for (const name of bundled)
	for (const entry of (await readPackage(name)).pi?.extensions ?? [])
		expectedExtensions.push(`./node_modules/${name}/${entry.replace(/^\.\//u, "")}`);
if (JSON.stringify(packageJson.pi?.extensions) !== JSON.stringify(expectedExtensions))
	fail(`pi.extensions must list every bundled entry: ${JSON.stringify(expectedExtensions)}`);
const expectedSkills = [
	"./node_modules/@gyoungwe/pi-knowledge/skills/*",
	"./node_modules/@gyoungwe/pi-research/skills/*",
];
if (JSON.stringify(packageJson.pi?.skills) !== JSON.stringify(expectedSkills))
	fail("pi.skills do not match bundled package skills");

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
