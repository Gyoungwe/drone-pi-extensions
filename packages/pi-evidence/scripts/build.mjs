#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
	const buildResult = await build({
		entryPoints: ["index", "index.readonly", "extension"].map((entry) =>
			join(packageRoot, `src/${entry}.ts`),
		),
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
			inputsSha256: await digestInputFiles(root, Object.keys(buildResult.metafile?.inputs || {})),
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
for (const pattern of LIBRARY_FORBIDDEN)
	if (pattern.test(output))
		throw new Error(`pi-evidence library bundle contains forbidden import: ${pattern}`);
for (const pattern of READONLY_FORBIDDEN)
	if (pattern.test(readonlyOutput))
		throw new Error(`pi-evidence read-only bundle contains forbidden import or write API: ${pattern}`);
for (const pattern of COMMON_FORBIDDEN)
	if (pattern.test(extensionOutput))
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
if (!extensionOutput.includes(JSON.stringify("evidence_capture")))
	throw new Error("pi-evidence extension bundle is missing evidence_capture");
if (!extensionOutput.includes(JSON.stringify("evidence_freeze_plan")))
	throw new Error("pi-evidence extension bundle is missing evidence_freeze_plan");
if (!output.includes(JSON.stringify("drone-evidence-capsule")))
	throw new Error("pi-evidence library bundle is missing the capsule format");
console.log(`pi-evidence package artifacts ${check ? "are up to date" : "built"}`);
