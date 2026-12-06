#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { digestInputFiles, sha256, syncBuildManifest } from "../../../scripts/lib/package-build.mjs";

const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const sourceRoot = join(packageRoot, "src");
const distRoot = join(packageRoot, "dist");
const checkOnly = process.argv.includes("--check");
const execFileAsync = promisify(execFile);
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));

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

const COMMON_FORBIDDEN = [
	/(?:from|import\s*\(|require\s*\()\s*["']electron["']/u,
	/(?:from|import\s*\(|require\s*\()\s*["']@drone\//u,
	/(?:from|import\s*\(|require\s*\()\s*["']\.\.\/\.\./u,
	/(?:from|import\s*\(|require\s*\()\s*["']@gyoungwe\//u,
	/(?:from|import\s*\(|require\s*\()\s*["']@earendil-works\//u,
	/(?:from|import\s*\(|require\s*\()\s*["'](?:node:)?child_process["']/u,
];
const FS_FORBIDDEN = /(?:from|import\s*\(|require\s*\()\s*["'](?:node:)?fs(?:\/promises)?["']/u;

function validateBundle(output, kind, markers) {
	const forbidden = kind === "full-extension" ? COMMON_FORBIDDEN : [...COMMON_FORBIDDEN, FS_FORBIDDEN];
	for (const pattern of forbidden)
		if (pattern.test(output)) throw new Error(`${kind} bundle contains forbidden import: ${pattern}`);
	if (kind === "extension" && output.includes(JSON.stringify("analysis_run")))
		throw new Error("read-only bundle must not register analysis_run");
	for (const marker of markers)
		if (!output.includes(kind === "library" ? marker : JSON.stringify(marker)))
			throw new Error(`${kind} bundle is missing ${marker}`);
}

const outputs = ["index.mjs", "index.readonly.mjs", "extension.mjs"];
if (!checkOnly) {
	await rm(distRoot, { recursive: true, force: true });
	await mkdir(distRoot, { recursive: true });
	const sharedResult = await build({
		entryPoints: {
			index: join(sourceRoot, "index.ts"),
			extension: join(sourceRoot, "extension.ts"),
		},
		outdir: distRoot,
		bundle: true,
		splitting: true,
		chunkNames: "chunks/[name]-[hash]",
		outExtension: { ".js": ".mjs" },
		format: "esm",
		platform: "node",
		packages: "bundle",
		minify: true,
		keepNames: true,
		metafile: true,
		sourcemap: false,
		logLevel: "silent",
	});
	const readonlyResult = await build({
		entryPoints: [join(sourceRoot, "index.readonly.ts")],
		outfile: join(distRoot, "index.readonly.mjs"),
		bundle: true,
		format: "esm",
		platform: "node",
		packages: "bundle",
		minify: true,
		keepNames: true,
		metafile: true,
		sourcemap: false,
		logLevel: "silent",
	});
	const results = [sharedResult, readonlyResult];
	await execFileAsync("tsc", ["-p", join(packageRoot, "tsconfig.build.json")], {
		cwd: workspaceRoot,
		maxBuffer: 8 * 1024 * 1024,
	});
	for (const file of outputs) {
		const path = join(distRoot, file);
		const text = await readFile(path, "utf8");
		if (!text.startsWith("// @ts-nocheck")) await writeFile(path, `// @ts-nocheck\n${text}`, "utf8");
	}
	const allInputs = results.flatMap((res) => Object.keys(res.metafile?.inputs || {}));
	const manifestOutputs = Object.fromEntries(
		await Promise.all(
			[...outputs, "index.d.ts", "index.readonly.d.ts", "extension.d.ts"].map(async (file) => [
				`dist/${file}`,
				sha256(await readFile(join(distRoot, file))),
			]),
		),
	);
	await syncBuildManifest(
		join(packageRoot, "build-manifest.json"),
		{
			version: 1,
			generator: "packages/pi-analysis/scripts/build.mjs",
			inputsSha256: await digestInputFiles(workspaceRoot, allInputs),
			outputs: manifestOutputs,
		},
		{ check: false, indent: "\t", staleMessage: "pi-analysis build-manifest.json is stale" },
	);
}

for (const file of [
	"index.d.ts",
	"index.readonly.d.ts",
	"extension.d.ts",
	"assembly.d.ts",
	"bulk-rnaseq.d.ts",
	"registry.d.ts",
	"analysis-contract.d.ts",
	"evidence-plan.d.ts",
]) {
	if (!existsSync(join(distRoot, file))) throw new Error(`declaration output is missing: dist/${file}`);
}
const chunkDir = join(distRoot, "chunks");
const chunkFiles = existsSync(chunkDir) ? await readdir(chunkDir) : [];
const sharedChunkText = (
	await Promise.all(
		chunkFiles.filter((f) => f.endsWith(".mjs")).map((f) => readFile(join(chunkDir, f), "utf8")),
	)
).join("\n");
validateBundle(await readFile(join(distRoot, "index.readonly.mjs"), "utf8"), "extension", [
	"analysis_list_adapters",
	"analysis_assess_readiness",
	"analysis_prepare_evidence",
]);
validateBundle(
	`${await readFile(join(distRoot, "extension.mjs"), "utf8")}\n${sharedChunkText}`,
	"full-extension",
	["analysis_run"],
);
validateBundle(`${await readFile(join(distRoot, "index.mjs"), "utf8")}\n${sharedChunkText}`, "library", [
	"createAnalysisAdapterRegistry",
	"bulk-rnaseq",
	"assembly",
]);
console.log(`pi-analysis package artifacts ${checkOnly ? "are present" : "built"}`);
