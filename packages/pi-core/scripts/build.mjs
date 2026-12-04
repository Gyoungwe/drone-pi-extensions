#!/usr/bin/env node
import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "pi-core",
	generator: "packages/pi-core/scripts/build.mjs",
	entries: [
		"index",
		"index.readonly",
		"lib",
		{ entry: "src/task-runtime/pdf-worker.ts", out: "dist/pdf-worker.mjs" },
	],
	esbuildOptions: {
		minify: true,
		keepNames: true,
		external: ["@earendil-works/*"],
		// The PDF worker is a sibling file of the bundle that starts it.
		define: { "import.meta.worker": JSON.stringify("./pdf-worker.mjs") },
	},
	normalizeNodeModulesInputs: true,
	forbidPiEntries: new Set(["dist/lib.mjs"]),
	readOnlyOptions: {
		// Only the memory store modules (T758) may import fs write APIs in the read-only entry.
		allowWriters: new Set(["src/memory/files.ts", "src/memory/migrate.ts", "src/memory/revisions.ts"]),
	},
});
