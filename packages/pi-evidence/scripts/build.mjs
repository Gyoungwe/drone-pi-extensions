#!/usr/bin/env node

// Build the evidence contract as a self-contained, read-only Pi extension.
// Bytes, persistence and execution remain host-owned composition-root concerns.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { stageBundledPluginApi } from "../../../scripts/bundled-plugin-api.mjs";

const root = resolve(import.meta.dirname, "../../..");
const packageRoot = join(root, "packages/pi-evidence");
await stageBundledPluginApi(packageRoot);
const distRoot = join(packageRoot, "dist");
const check = process.argv.includes("--check");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function checkOutput() {
	const outputPath = join(distRoot, "index.mjs");
	const hostOutputPath = join(distRoot, "host.mjs");
	const runtimeOutputPath = join(distRoot, "desktop-runtime.mjs");
	if (!existsSync(outputPath) || !existsSync(hostOutputPath) || !existsSync(runtimeOutputPath))
		throw new Error("pi-evidence dist/index.mjs, dist/host.mjs and dist/desktop-runtime.mjs are required");
	const output = await readFile(outputPath, "utf8");
	const hostOutput = await readFile(hostOutputPath, "utf8");
	const runtimeOutput = await readFile(runtimeOutputPath, "utf8");
	for (const pattern of [
		/(?:from|import\s*\(|require\s*\()["']electron["']/u,
		/(?:from|import\s*\(|require\s*\()["']@drone\/(?:backend|desktop)["']/u,
		/(?:from|import\s*\(|require\s*\()["']@earendil-works\/pi-[^"']+["']/u,
		/(?:from|import\s*\(|require\s*\()["']node:fs(?:\/promises)?["']/u,
		/(?:from|import\s*\(|require\s*\()["']\.\.\/\.\./u,
	]) {
		if (pattern.test(output)) throw new Error(`pi-evidence bundle contains forbidden import: ${pattern}`);
		if (pattern.test(hostOutput))
			throw new Error(`pi-evidence host bundle contains forbidden import: ${pattern}`);
		if (pattern.test(runtimeOutput))
			throw new Error(`pi-evidence desktop runtime bundle contains forbidden import: ${pattern}`);
	}
	for (const name of [
		"evidence_validate_analysis_plan",
		"evidence_validate_manifest",
		"evidence_validate_capsule",
		"evidence_verify_replay",
		"drone-evidence-capsule",
	]) {
		if (!output.includes(JSON.stringify(name))) throw new Error(`pi-evidence bundle is missing ${name}`);
	}
}

if (!check) {
	await rm(distRoot, { recursive: true, force: true });
	await mkdir(distRoot, { recursive: true });
	const buildResult = await build({
		entryPoints: ["index", "host", "desktop-runtime"].map((entry) => join(packageRoot, `src/${entry}.ts`)),
		outdir: distRoot,
		bundle: true,
		format: "esm",
		platform: "node",
		packages: "bundle",
		outExtension: { ".js": ".mjs" },
		metafile: true,
		sourcemap: false,
		logLevel: "silent",
	});
	for (const outputFile of ["index.mjs", "host.mjs", "desktop-runtime.mjs"]) {
		let output = await readFile(join(distRoot, outputFile), "utf8");
		if (!output.startsWith("// @ts-nocheck")) {
			output = `// @ts-nocheck\n${output}`;
			await writeFile(join(distRoot, outputFile), output, "utf8");
		}
	}
	const inputHash = createHash("sha256");
	for (const input of Object.keys(buildResult.metafile?.inputs || {}).sort()) {
		inputHash.update(input.replaceAll("\\", "/"));
		inputHash.update("\0");
		const candidate = resolve(root, input);
		if (existsSync(candidate)) inputHash.update(await readFile(candidate));
		inputHash.update("\0");
	}
	await writeFile(
		join(packageRoot, "build-manifest.json"),
		`${JSON.stringify(
			{
				version: 1,
				generator: "packages/pi-evidence/scripts/build.mjs",
				inputsSha256: inputHash.digest("hex"),
				outputs: {
					"dist/index.mjs": sha256(await readFile(join(distRoot, "index.mjs"))),
					"dist/host.mjs": sha256(await readFile(join(distRoot, "host.mjs"))),
					"dist/desktop-runtime.mjs": sha256(await readFile(join(distRoot, "desktop-runtime.mjs"))),
				},
			},
			null,
			"\t",
		)}\n`,
	);
}
await checkOutput();
console.log(`pi-evidence package artifacts ${check ? "are up to date" : "built"}`);
