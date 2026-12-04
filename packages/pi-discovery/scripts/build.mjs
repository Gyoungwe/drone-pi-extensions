#!/usr/bin/env node
import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "pi-discovery",
	generator: "packages/pi-discovery/scripts/build.mjs",
	entries: ["index", "index.readonly", "lib"],
	esbuildOptions: { packages: "bundle" },
	prefixTsNoCheck: true,
	forbiddenPattern:
		/(?:from|import\s*\(|require\s*\()\s*["'](?:electron|@drone\/backend|@drone\/desktop|@earendil-works\/pi-|@gyoungwe\/)/u,
	manifestIndent: "\t",
	staleMessage: "pi-discovery build manifest is stale; run npm run build",
	checkOutputMatch: true,
});
