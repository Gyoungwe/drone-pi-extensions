#!/usr/bin/env node
import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "pi-studio",
	generator: "packages/pi-studio/scripts/build.mjs",
	entries: ["index", "index.readonly", "lib"],
	esbuildOptions: {
		minify: true,
		keepNames: true,
		external: ["@earendil-works/*"],
		banner: {
			js: 'import { createRequire as __piStudioCreateRequire } from "node:module";\nconst require = __piStudioCreateRequire(import.meta.url);',
		},
	},
	normalizeNodeModulesInputs: true,
	forbidPiEntries: new Set(["dist/lib.mjs"]),
	readOnlyOptions: { forbidOpen: true },
});
