#!/usr/bin/env node
import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "pi-core",
	generator: "packages/pi-core/scripts/build.mjs",
	entries: ["index", "index.readonly", "lib"],
	esbuildOptions: {
		minify: true,
		keepNames: true,
		external: ["@earendil-works/*"],
	},
	normalizeNodeModulesInputs: true,
	forbidPiEntries: new Set(["dist/lib.mjs"]),
	readOnlyOptions: {
		// Only the memory store modules (T758) may import fs write APIs in the read-only entry.
		allowWriters: new Set([
			"src/memory/archive.ts",
			"src/memory/core-profile.ts",
			"src/memory/files.ts",
			"src/memory/lock.ts",
			"src/memory/migrate.ts",
			"src/memory/revisions.ts",
			"../node-runtime/src/fs-atomic.ts",
		]),
		skipNodeModules: true,
	},
});
