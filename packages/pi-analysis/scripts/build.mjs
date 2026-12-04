#!/usr/bin/env node

import { execFile } from "node:child_process";
// Build the portable analysis package: a self-contained read-only Pi extension
// entry plus a library entry. Execution, authorization and persistence stay with
// the caller; the bundles have no runtime dependencies.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";

const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const sourceRoot = join(packageRoot, "src");
const distRoot = join(packageRoot, "dist");
const outputPath = join(distRoot, "index.mjs");
const readonlyOutputPath = join(distRoot, "index.readonly.mjs");
const extensionOutputPath = join(distRoot, "extension.mjs");
const packageJsonPath = join(packageRoot, "package.json");
const buildManifestPath = join(packageRoot, "build-manifest.json");
const checkOnly = process.argv.includes("--check");
const execFileAsync = promisify(execFile);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));

function validateMetadata() {
	if (packageJson.name !== "@gyoungwe/pi-analysis") throw new Error("unexpected package name");
	if (packageJson.main !== "./dist/index.mjs") throw new Error("main must point at the library bundle");
	if (
		JSON.stringify(packageJson.pi?.extensions) !==
		JSON.stringify(["./dist/extension.mjs", "./dist/index.readonly.mjs"])
	)
		throw new Error("pi.extensions must list extension.mjs and index.readonly.mjs");
	if (packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"] !== ">=1.1.0 <2.0.0")
		throw new Error("Pi coding-agent must remain a peer dependency >=1.1.0 <2.0.0");
	if (Object.keys(packageJson.dependencies ?? {}).length > 0)
		throw new Error("pi-analysis must not have runtime dependencies");
}

function validateSource() {
	for (const file of [
		"analysis-run-helpers.ts",
		"analysis-run.ts",
		"assembly.ts",
		"bulk-rnaseq.ts",
		"evidence-plan.ts",
		"extension.ts",
		"index.readonly.ts",
		"index.ts",
		"registry.ts",
	]) {
		if (!existsSync(join(sourceRoot, file))) throw new Error(`source file is missing: ${file}`);
	}
}

function validateDeclarations() {
	for (const file of [
		"index.d.ts",
		"index.readonly.d.ts",
		"extension.d.ts",
		"assembly.d.ts",
		"bulk-rnaseq.d.ts",
		"registry.d.ts",
		"analysis-contract.d.ts",
		"evidence-plan.d.ts",
	])
		if (!existsSync(join(distRoot, file))) throw new Error(`declaration output is missing: dist/${file}`);
}

function validateBundle(output, kind) {
	const commonForbidden = [
		/(?:from|import\s*\(|require\s*\()\s*["']electron["']/u,
		/(?:from|import\s*\(|require\s*\()\s*["']@drone\//u,
		/(?:from|import\s*\(|require\s*\()\s*["']\.\.\/\.\./u,
		/(?:from|import\s*\(|require\s*\()\s*["']@gyoungwe\//u,
		/(?:from|import\s*\(|require\s*\()\s*["']@earendil-works\//u,
		/(?:from|import\s*\(|require\s*\()\s*["'](?:node:)?child_process["']/u,
	];
	const forbidden =
		kind === "full-extension"
			? commonForbidden
			: [...commonForbidden, /(?:from|import\s*\(|require\s*\()\s*["'](?:node:)?fs(?:\/promises)?["']/u];
	for (const pattern of forbidden) {
		if (pattern.test(output)) throw new Error(`${kind} bundle contains forbidden import: ${pattern}`);
	}
	if (kind === "extension" && output.includes(JSON.stringify("analysis_run")))
		throw new Error("read-only bundle must not register analysis_run");
	const markers =
		kind === "extension"
			? ["analysis_list_adapters", "analysis_assess_readiness", "analysis_prepare_evidence"]
			: kind === "full-extension"
				? ["analysis_run"]
				: ["createAnalysisAdapterRegistry", "bulk-rnaseq", "assembly"];
	for (const marker of markers) {
		if (!output.includes(kind === "library" ? marker : JSON.stringify(marker)))
			throw new Error(`${kind} bundle is missing ${marker}`);
	}
}

validateMetadata();
validateSource();

if (!checkOnly) {
	await rm(distRoot, { recursive: true, force: true });
	await mkdir(distRoot, { recursive: true });
	const [libraryBuild, readonlyBuild, fullExtensionBuild] = await Promise.all([
		build({
			entryPoints: [join(sourceRoot, "index.ts")],
			outfile: outputPath,
			bundle: true,
			format: "esm",
			platform: "node",
			packages: "bundle",
			metafile: true,
			sourcemap: false,
			logLevel: "silent",
		}),
		build({
			entryPoints: [join(sourceRoot, "index.readonly.ts")],
			outfile: readonlyOutputPath,
			bundle: true,
			format: "esm",
			platform: "node",
			packages: "bundle",
			metafile: true,
			sourcemap: false,
			logLevel: "silent",
		}),
		build({
			entryPoints: [join(sourceRoot, "extension.ts")],
			outfile: extensionOutputPath,
			bundle: true,
			format: "esm",
			platform: "node",
			packages: "bundle",
			metafile: true,
			sourcemap: false,
			logLevel: "silent",
		}),
	]);
	await execFileAsync("tsc", ["-p", join(packageRoot, "tsconfig.build.json")], {
		cwd: workspaceRoot,
		maxBuffer: 8 * 1024 * 1024,
	});
	for (const path of [outputPath, readonlyOutputPath, extensionOutputPath]) {
		const output = await readFile(path, "utf8");
		if (!output.startsWith("// @ts-nocheck")) await writeFile(path, `// @ts-nocheck\n${output}`, "utf8");
	}
	const inputHash = createHash("sha256");
	for (const input of [
		...new Set([
			...Object.keys(libraryBuild.metafile?.inputs || {}),
			...Object.keys(readonlyBuild.metafile?.inputs || {}),
			...Object.keys(fullExtensionBuild.metafile?.inputs || {}),
		]),
	].sort()) {
		const normalized = input.replaceAll("\\", "/");
		inputHash.update(normalized);
		inputHash.update("\0");
		const candidate = resolve(workspaceRoot, input);
		if (existsSync(candidate)) inputHash.update(await readFile(candidate));
		inputHash.update("\0");
	}
	await writeFile(
		buildManifestPath,
		`${JSON.stringify(
			{
				version: 1,
				generator: "packages/pi-analysis/scripts/build.mjs",
				inputsSha256: inputHash.digest("hex"),
				outputs: {
					"dist/index.mjs": sha256(await readFile(outputPath)),
					"dist/index.readonly.mjs": sha256(await readFile(readonlyOutputPath)),
					"dist/extension.mjs": sha256(await readFile(extensionOutputPath)),
					"dist/index.d.ts": sha256(await readFile(join(distRoot, "index.d.ts"))),
					"dist/index.readonly.d.ts": sha256(await readFile(join(distRoot, "index.readonly.d.ts"))),
					"dist/extension.d.ts": sha256(await readFile(join(distRoot, "extension.d.ts"))),
				},
			},
			null,
			"\t",
		)}\n`,
	);
}

validateDeclarations();
validateBundle(await readFile(readonlyOutputPath, "utf8"), "extension");
validateBundle(await readFile(extensionOutputPath, "utf8"), "full-extension");
validateBundle(await readFile(outputPath, "utf8"), "library");
console.log(`pi-analysis package artifacts ${checkOnly ? "are present" : "built"}`);
