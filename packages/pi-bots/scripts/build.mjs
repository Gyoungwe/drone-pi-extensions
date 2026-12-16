#!/usr/bin/env node
import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "pi-bots",
	generator: "packages/pi-bots/scripts/build.mjs",
	entries: ["index", "index.readonly", "lib", "store"],
	esbuildOptions: { minify: true, keepNames: true, external: ["@earendil-works/*"] },
	normalizeNodeModulesInputs: true,
	forbidPiEntries: new Set(["dist/lib.mjs", "dist/store.mjs"]),
	readOnlyOptions: {
		// Only the atomic handoff/run store writer modules may import fs write APIs in the read-only entry.
		allowWriters: new Set([
			"src/store/atomic.ts",
			"src/store/handoffs.ts",
			"src/store/runs.ts",
			"../node-runtime/src/file-lock.ts",
			"../node-runtime/src/fs-atomic.ts",
		]),
		skipNodeModules: true,
	},
});
