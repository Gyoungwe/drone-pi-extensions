import { build } from "esbuild";

const result = await build({
	metafile: true,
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

const status = result.metafile.outputs["dist/status.readonly.mjs"];
if (
	status.imports.some(({ path }) => path === "node:child_process") ||
	Object.keys(status.inputs).some((path) => /(?:fs-atomic|atomic-write|json-store)\.ts$/.test(path))
) {
	throw new Error("Fastbrain status must not bundle writers or child processes");
}
