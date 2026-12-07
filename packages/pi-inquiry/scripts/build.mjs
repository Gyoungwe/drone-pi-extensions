import { resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "Inquiry canonical",
	generator: "packages/pi-inquiry/scripts/build.mjs",
	entries: ["index", "index.readonly", "lib"],
	esbuildOptions: {
		minify: true,
		external: ["node:*"],
	},
	forbiddenPattern: /(?:from|import\s*\(|require\s*\()\s*"(?:@gyoungwe\/|@earendil-works\/|electron)/u,
	staleMessage: "Stale Inquiry build manifest",
});
