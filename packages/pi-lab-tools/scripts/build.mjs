#!/usr/bin/env node
import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "pi-lab-tools",
	generator: "packages/pi-lab-tools/scripts/build.mjs",
	entries: ["index", "agy.provider", "index.readonly", "lib"],
	esbuildOptions: { minify: true, keepNames: true, external: ["@earendil-works/*"] },
	normalizeNodeModulesInputs: true,
	forbidPiEntries: new Set(["dist/lib.mjs"]),
	readOnlyOptions: { forbidOpen: true },
});
