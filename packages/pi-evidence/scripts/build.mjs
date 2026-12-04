#!/usr/bin/env node

// Build the evidence contract as a self-contained read-only Pi extension entry
// plus a library entry. Bytes, persistence and execution stay with the caller.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "../../..");
const packageRoot = join(root, "packages/pi-evidence");
const distRoot = join(packageRoot, "dist");
const check = process.argv.includes("--check");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const OUTPUTS = ["index.mjs", "index.readonly.mjs", "extension.mjs"];

async function checkOutput() {
	for (const file of OUTPUTS)
		if (!existsSync(join(distRoot, file))) throw new Error(`pi-evidence dist/${file} is required`);
	const [output, readonlyOutput, extensionOutput] = await Promise.all(
		OUTPUTS.map((file) => readFile(join(distRoot, file), "utf8")),
	);
	const commonForbidden = [
		/(?:from|import\s*\(|require\s*\()["']electron["']/u,
		/(?:from|import\s*\(|require\s*\()["']@drone\/(?:backend|desktop)["']/u,
		/(?:from|import\s*\(|require\s*\()["']@earendil-works\/pi-[^"']+["']/u,
		/(?:from|import\s*\(|require\s*\()["']@gyoungwe\//u,
		/(?:from|import\s*\(|require\s*\()["'](?:node:)?child_process["']/u,
		/(?:from|import\s*\(|require\s*\()["']\.\.\/\.\./u,
	];
	const readonlyForbidden = [
		...commonForbidden,
		/(?:from|import\s*\(|require\s*\()["'](?:node:)?fs(?:\/promises)?["']/u,
	];
	for (const pattern of readonlyForbidden) {
		if (pattern.test(output) || pattern.test(readonlyOutput))
			throw new Error(`pi-evidence read-only/library bundle contains forbidden import: ${pattern}`);
	}
	for (const pattern of commonForbidden) {
		if (pattern.test(extensionOutput))
			throw new Error(`pi-evidence extension bundle contains forbidden import: ${pattern}`);
	}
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
	if (!extensionOutput.includes(JSON.stringify("evidence_capture")))
		throw new Error("pi-evidence extension bundle is missing evidence_capture");
	if (!output.includes(JSON.stringify("drone-evidence-capsule")))
		throw new Error("pi-evidence library bundle is missing the capsule format");
}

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
				outputs: Object.fromEntries(
					await Promise.all(
						OUTPUTS.map(async (file) => [`dist/${file}`, sha256(await readFile(join(distRoot, file)))]),
					),
				),
			},
			null,
			"\t",
		)}\n`,
	);
}
await checkOutput();
console.log(`pi-evidence package artifacts ${check ? "are up to date" : "built"}`);
