#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
	assertReadOnlyBundle,
	collectFiles,
	digestInputFiles,
	sha256,
	syncBuildManifest,
} from "../../../scripts/lib/package-build.mjs";

const packageRoot = resolve(import.meta.dirname, "..");
const checkOnly = process.argv.includes("--check");
const fail = (message) => {
	throw new Error(`[pi-research build] ${message}`);
};
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
if (packageJson.name !== "@gyoungwe/pi-research") fail("unexpected package name");
if (
	JSON.stringify(packageJson.pi?.extensions) !==
	JSON.stringify(["./dist/index.mjs", "./dist/index.readonly.mjs"])
)
	fail("pi.extensions must list both entries");
if (packageJson.exports?.["."]?.import !== "./dist/lib.mjs") fail("the library export must be dist/lib.mjs");

// pdf.js stays a runtime dependency instead of being copied into each entry.
const sharedCompiled = await build({
	absWorkingDir: packageRoot,
	entryPoints: { index: "src/index.ts", lib: "src/lib.ts" },
	bundle: true,
	splitting: true,
	chunkNames: "chunks/[name]-[hash]",
	format: "esm",
	platform: "node",
	target: "node20",
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	sourcemap: false,
	minify: true,
	keepNames: true,
	preserveSymlinks: true,
	external: ["node:*", "pdfjs-dist", "pdfjs-dist/*", "@earendil-works/*"],
	metafile: true,
	write: false,
});
const readonlyCompiled = await build({
	absWorkingDir: packageRoot,
	entryPoints: { "index.readonly": "src/index.readonly.ts" },
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	sourcemap: false,
	minify: true,
	keepNames: true,
	preserveSymlinks: true,
	external: ["node:*", "pdfjs-dist", "pdfjs-dist/*", "@earendil-works/*"],
	metafile: true,
	write: false,
});
const compiled = {
	metafile: {
		inputs: { ...sharedCompiled.metafile.inputs, ...readonlyCompiled.metafile.inputs },
	},
	outputFiles: [...sharedCompiled.outputFiles, ...readonlyCompiled.outputFiles],
};

// Source may import internal @gyoungwe/node-runtime/* (inlined by esbuild) and brand symbols,
// but output bundles must NEVER reference @gyoungwe/, @drone/, electron, or drone:.
const FORBIDDEN_BUNDLE = /(?:@drone\/|@gyoungwe\/|["']electron(?:\/|["'])|["']drone:)/u;
const ALLOWED_SOURCE_REFS =
	/(?:Symbol\.for\("@gyoungwe\/pi-research\/[a-z-]+@\d+"\)|from\s+["']@gyoungwe\/node-runtime\/[a-z-]+["'])/gu;
const inputs = Object.keys(compiled.metafile.inputs).sort();
for (const input of inputs) {
	for (const imported of compiled.metafile.inputs[input].imports) {
		const isInternalRuntime =
			imported.path.startsWith("@gyoungwe/node-runtime/") ||
			/(?:^|\/)node_modules\/@gyoungwe\/node-runtime\//u.test(imported.path);
		if (!isInternalRuntime && FORBIDDEN_BUNDLE.test(imported.path))
			fail(`forbidden dependency in ${input}: ${imported.path}`);
	}
	if (input.startsWith("src/")) {
		const source = await readFile(join(packageRoot, input), "utf8");
		if (FORBIDDEN_BUNDLE.test(source.replaceAll(ALLOWED_SOURCE_REFS, "")))
			fail(`forbidden source dependency in ${input}`);
	}
}

const artifacts = new Map(
	compiled.outputFiles.map((file) => [relative(packageRoot, file.path), Buffer.from(file.contents)]),
);
const bundle = (file) => artifacts.get(file).toString("utf8");
const sharedChunkText = [...artifacts.entries()]
	.filter(([file]) => file.startsWith("dist/chunks/"))
	.map(([, buf]) => buf.toString("utf8"))
	.join("\n");
for (const [file] of artifacts) {
	if (
		file.endsWith(".mjs") &&
		/(?:from|import\s*\(|require\s*\()\s*["'](?:@drone\/|@gyoungwe\/|electron)/u.test(bundle(file))
	)
		fail(`${file} contains a forbidden runtime import`);
}
const TOOLS = {
	"dist/index.mjs": [
		"research_deposit_research_note",
		"research_loop",
		"research_zotero_save",
		"research_zotero_update",
	],
	"dist/index.readonly.mjs": [
		"research_search_sources",
		"research_read_source",
		"research_read_pdf_pages",
		"research_answer_sources",
		"research_status",
		"connector_list",
		"connector_get",
		"research_zotero_status",
		"web_search",
		"fetch_content",
		"literature_search",
		"literature_fulltext",
		"citation_verify",
	],
};
for (const [file, names] of Object.entries(TOOLS)) {
	const haystack = file === "dist/index.readonly.mjs" ? bundle(file) : `${bundle(file)}\n${sharedChunkText}`;
	for (const name of names) if (!haystack.includes(JSON.stringify(name))) fail(`${file} is missing ${name}`);
}
await assertReadOnlyBundle({
	name: "dist/index.readonly.mjs",
	text: bundle("dist/index.readonly.mjs"),
	root: packageRoot,
	strictBundleFs: true,
	forbidOpen: true,
});
for (const marker of ["drone-connector-receipt/v1", "browser-navigation"])
	if (!`${bundle("dist/lib.mjs")}\n${sharedChunkText}`.includes(JSON.stringify(marker)))
		fail(`dist/lib.mjs is missing ${marker}`);

const temporary = await mkdtemp(join(tmpdir(), "pi-research-types-"));
try {
	const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
	execFileSync(process.execPath, [tsc, "--project", "tsconfig.build.json", "--outDir", temporary], {
		cwd: packageRoot,
		stdio: "pipe",
	});
	for (const full of await collectFiles(temporary))
		artifacts.set(`dist/types/${relative(temporary, full).replaceAll("\\", "/")}`, await readFile(full));
} finally {
	await rm(temporary, { recursive: true, force: true });
}

const srcFiles = (await collectFiles(join(packageRoot, "src"))).map((p) =>
	relative(packageRoot, p).replaceAll("\\", "/"),
);
const buildManifest = {
	version: 1,
	generator: "packages/pi-research/scripts/build.mjs",
	inputsSha256: await digestInputFiles(packageRoot, [
		...inputs,
		...srcFiles,
		"package.json",
		"tsconfig.build.json",
		"scripts/build.mjs",
	]),
	outputs: Object.fromEntries(
		[...artifacts].sort(([a], [b]) => a.localeCompare(b)).map(([file, bytes]) => [file, sha256(bytes)]),
	),
};

if (checkOnly) {
	for (const [file, bytes] of artifacts)
		if (!(await readFile(join(packageRoot, file))).equals(bytes))
			fail(`${file} differs from a clean rebuild`);
	if ((await collectFiles(join(packageRoot, "dist"))).length !== artifacts.size)
		fail("dist contains stale artifacts");
} else {
	await rm(join(packageRoot, "dist"), { recursive: true, force: true });
	for (const [file, bytes] of artifacts) {
		await mkdir(dirname(join(packageRoot, file)), { recursive: true });
		await writeFile(join(packageRoot, file), bytes);
	}
}
await syncBuildManifest(join(packageRoot, "build-manifest.json"), buildManifest, {
	check: checkOnly,
	indent: 2,
	staleMessage: "[pi-research build] build-manifest.json is stale; run npm run build",
});
console.log(`pi-research source artifacts ${checkOnly ? "match a clean rebuild" : "built"}`);
