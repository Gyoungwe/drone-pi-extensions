#!/usr/bin/env node

// Turbo links a workspace dependency into the task graph only when the local
// package version satisfies the range its dependent declares. On a mismatch it
// silently drops the edge (no warning, exit 0), so research-suite would stage
// packages that were never checked. npm links workspaces from the lockfile and
// never reports this, so `check:turbo` runs this gate before Turbo builds its graph.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import semver from "semver";

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const repoRoot = resolve(import.meta.dirname, "..");
const packagesRoot = join(repoRoot, "packages");

const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const workspacePackages = readdirSync(packagesRoot, { withFileTypes: true })
	.filter((entry) => entry.isDirectory() && existsSync(join(packagesRoot, entry.name, "package.json")))
	.map((entry) => JSON.parse(readFileSync(join(packagesRoot, entry.name, "package.json"), "utf8")));
const localVersions = new Map(workspacePackages.map((pkg) => [pkg.name, pkg.version]));

const edges = [rootPackage, ...workspacePackages].flatMap((pkg) =>
	DEPENDENCY_FIELDS.flatMap((field) =>
		Object.entries(pkg[field] || {})
			.filter(([name]) => localVersions.has(name))
			.map(([name, spec]) => ({ from: pkg.name, name, spec, local: localVersions.get(name) })),
	),
);
// An unparseable spec (for example `workspace:*`) never satisfies, so it fails closed.
const dropped = edges.filter(({ spec, local }) => !semver.satisfies(local, semver.validRange(spec) || spec));

for (const { from, name, spec, local } of dropped)
	console.error(`版本不满足 → Turbo 会静默丢边: ${from} -> ${name}@${spec} (本地 ${local})`);
if (dropped.length) process.exit(1);
console.log(`Workspace dependency edges saturated: ${edges.length}`);
