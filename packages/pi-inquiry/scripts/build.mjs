import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { buildPackageEntries } from "../../../scripts/lib/package-build.mjs";

const require = createRequire(import.meta.url);

await buildPackageEntries({
	root: resolve(import.meta.dirname, ".."),
	label: "Inquiry canonical",
	generator: "packages/pi-inquiry/scripts/build.mjs",
	entries: ["index", "index.readonly", "lib"],
	esbuildOptions: {
		minify: true,
		plugins: [
			{
				name: "packaged-sqlite-wasm",
				setup(builder) {
					builder.onResolve({ filter: /^sql\.js$/ }, () => ({
						path: "./sql-wasm.cjs",
						external: true,
					}));
				},
			},
		],
	},
	forbiddenPattern: /(?:from|import\s*\(|require\s*\()\s*"(?:@gyoungwe\/|@earendil-works\/|electron)/u,
	extraArtifacts: [
		{
			inputKey: "sql.js/dist/sql-wasm.js",
			sourcePath: require.resolve("sql.js/dist/sql-wasm.js"),
			out: "dist/sql-wasm.cjs",
		},
		{
			inputKey: "sql.js/dist/sql-wasm.wasm",
			sourcePath: require.resolve("sql.js/dist/sql-wasm.wasm"),
			out: "dist/sql-wasm.wasm",
		},
		{
			inputKey: "sql.js/LICENSE",
			sourcePath: resolve(dirname(require.resolve("sql.js/dist/sql-wasm.js")), "../LICENSE"),
			out: "dist/SQLJS-LICENSE",
		},
	],
	staleMessage: "Stale Inquiry build manifest",
});
