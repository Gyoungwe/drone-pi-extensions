import { build } from "esbuild";

await build({
	entryPoints: [
		"src/index.ts",
		"src/status.readonly.ts",
		"src/config.ts",
		"src/calibrate.ts",
		"src/service.ts",
	],
	outdir: "dist",
	platform: "node",
	format: "esm",
	bundle: true,
	outExtension: { ".js": ".mjs" },
	external: ["@earendil-works/pi-coding-agent"],
	banner: {
		js: 'import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);',
	},
});
