#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { digestInputFiles, sha256, syncBuildManifest } from "../../../scripts/lib/package-build.mjs";

const root = resolve(import.meta.dirname, "../../..");
const packageRoot = join(root, "packages/pi-evidence");
const distRoot = join(packageRoot, "dist");
const check = process.argv.includes("--check");
const OUTPUTS = ["index.mjs", "index.readonly.mjs", "extension.mjs"];

const COMMON_FORBIDDEN = [
	/(?:from|import\s*\(|require\s*\()["']electron["']/u,
	/(?:from|import\s*\(|require\s*\()["']@drone\/(?:backend|desktop)["']/u,
	/(?:from|import\s*\(|require\s*\()["']@earendil-works\/pi-[^"']+["']/u,
	/(?:from|import\s*\(|require\s*\()["']@gyoungwe\//u,
	/(?:from|import\s*\(|require\s*\()["'](?:node:)?child_process["']/u,
	/(?:from|import\s*\(|require\s*\()["']\.\.\/\.\./u,
];
const LIBRARY_FORBIDDEN = [
	...COMMON_FORBIDDEN,
	/(?:from|import\s*\(|require\s*\()["'](?:node:)?fs(?:\/promises)?["']/u,
];
const READONLY_FORBIDDEN = [
	...COMMON_FORBIDDEN,
	/\b(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|unlink|unlinkSync|rename|renameSync|rm|rmSync)\b/u,
];

if (!check) {
	await rm(distRoot, { recursive: true, force: true });
	await mkdir(distRoot, { recursive: true });
	const sharedResult = await build({
		entryPoints: {
			index: join(packageRoot, "src/index.ts"),
			extension: join(packageRoot, "src/extension.ts"),
		},
		outdir: distRoot,
		bundle: true,
		splitting: true,
		chunkNames: "chunks/[name]-[hash]",
		format: "esm",
		platform: "node",
		packages: "bundle",
		minify: true,
		keepNames: true,
		outExtension: { ".js": ".mjs" },
		metafile: true,
		sourcemap: false,
		logLevel: "silent",
	});
	const readonlyResult = await build({
		entryPoints: [join(packageRoot, "src/index.readonly.ts")],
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
	const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
	execFileSync(process.execPath, [tsc, "-p", join(packageRoot, "tsconfig.build.json")], {
		cwd: packageRoot,
		stdio: "inherit",
	});
	const allInputs = [
		...Object.keys(sharedResult.metafile?.inputs || {}),
		...Object.keys(readonlyResult.metafile?.inputs || {}),
	];
	for (const outputFile of OUTPUTS) {
		const text = await readFile(join(distRoot, outputFile), "utf8");
		if (!text.startsWith("// @ts-nocheck"))
			await writeFile(join(distRoot, outputFile), `// @ts-nocheck\n${text}`, "utf8");
	}
	await syncBuildManifest(
		join(packageRoot, "build-manifest.json"),
		{
			version: 1,
			generator: "packages/pi-evidence/scripts/build.mjs",
			inputsSha256: await digestInputFiles(root, allInputs),
			outputs: Object.fromEntries(
				await Promise.all(
					OUTPUTS.map(async (file) => [`dist/${file}`, sha256(await readFile(join(distRoot, file)))]),
				),
			),
		},
		{ check: false, indent: "\t", staleMessage: "pi-evidence build-manifest.json is stale" },
	);
}

for (const file of OUTPUTS)
	if (!existsSync(join(distRoot, file))) throw new Error(`pi-evidence dist/${file} is required`);
const [output, readonlyOutput, extensionOutput] = await Promise.all(
	OUTPUTS.map((file) => readFile(join(distRoot, file), "utf8")),
);
const chunkDir = join(distRoot, "chunks");
const chunkFiles = existsSync(chunkDir)
	? await import("node:fs/promises").then((fs) => fs.readdir(chunkDir))
	: [];
const sharedChunkText = (
	await Promise.all(
		chunkFiles.filter((f) => f.endsWith(".mjs")).map((f) => readFile(join(chunkDir, f), "utf8")),
	)
).join("\n");
for (const pattern of LIBRARY_FORBIDDEN)
	if (pattern.test(output))
		throw new Error(`pi-evidence library bundle contains forbidden import: ${pattern}`);
for (const pattern of READONLY_FORBIDDEN)
	if (pattern.test(readonlyOutput))
		throw new Error(`pi-evidence read-only bundle contains forbidden import or write API: ${pattern}`);
for (const pattern of COMMON_FORBIDDEN)
	if (pattern.test(extensionOutput) || pattern.test(sharedChunkText))
		throw new Error(`pi-evidence extension bundle contains forbidden import: ${pattern}`);
for (const name of [
	"evidence_validate_analysis_plan",
	"evidence_validate_manifest",
	"evidence_validate_capsule",
	"evidence_verify_replay",
]) {
	if (!readonlyOutput.includes(JSON.stringify(name)))
		throw new Error(`pi-evidence read-only bundle is missing ${name}`);
}
if (readonlyOutput.includes(JSON.stringify("evidence_capture")))
	throw new Error("pi-evidence read-only bundle must not register evidence_capture");
if (readonlyOutput.includes(JSON.stringify("evidence_freeze_plan")))
	throw new Error("pi-evidence read-only bundle must not register evidence_freeze_plan");
if (!`${extensionOutput}\n${sharedChunkText}`.includes(JSON.stringify("evidence_capture")))
	throw new Error("pi-evidence extension bundle is missing evidence_capture");
if (!`${extensionOutput}\n${sharedChunkText}`.includes(JSON.stringify("evidence_freeze_plan")))
	throw new Error("pi-evidence extension bundle is missing evidence_freeze_plan");
if (!`${output}\n${sharedChunkText}`.includes(JSON.stringify("drone-evidence-capsule")))
	throw new Error("pi-evidence library bundle is missing the capsule format");
console.log(`pi-evidence package artifacts ${check ? "are up to date" : "built"}`);
