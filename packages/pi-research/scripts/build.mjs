#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const packageRoot = resolve(import.meta.dirname, "..");
const checkOnly = process.argv.includes("--check");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fail = (message) => {
	throw new Error(`[pi-research build] ${message}`);
};
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
if (packageJson.name !== "@gyoungwe/pi-research") fail("unexpected package name");
const ENTRIES = ["./dist/index.mjs", "./dist/index.readonly.mjs"];
if (JSON.stringify(packageJson.pi?.extensions) !== JSON.stringify(ENTRIES))
	fail("pi.extensions must list both entries");
if (packageJson.exports?.["."]?.import !== "./dist/lib.mjs") fail("the library export must be dist/lib.mjs");

// pdf.js stays a runtime dependency (installed next to the package) instead of being copied into each entry.
const compiled = await build({
	absWorkingDir: packageRoot,
	entryPoints: { index: "src/index.ts", "index.readonly": "src/index.readonly.ts", lib: "src/lib.ts" },
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	sourcemap: false,
	minifyIdentifiers: true,
	minifySyntax: true,
	minifyWhitespace: true,
	keepNames: true,
	preserveSymlinks: true,
	external: ["node:*", "pdfjs-dist", "pdfjs-dist/*", "@earendil-works/*"],
	metafile: true,
	write: false,
});
const forbidden = /(?:@drone\/|@gyoungwe\/|["']electron(?:\/|["'])|["']drone:)/u;
// Source text gets the same ban; only the brand of a bus answer (`Symbol.for("@gyoungwe/pi-research/<topic>@<major>")`,
// README "Events") may name the package, since it is a registry key and not an import.
const BRAND = /Symbol\.for\("@gyoungwe\/pi-research\/[a-z-]+@\d+"\)/gu;
const inputs = Object.keys(compiled.metafile.inputs).sort();
for (const input of inputs) {
	const metadata = compiled.metafile.inputs[input];
	for (const imported of metadata.imports) {
		if (forbidden.test(imported.path)) fail(`forbidden dependency in ${input}: ${imported.path}`);
	}
	if (input.startsWith("src/")) {
		const source = await readFile(join(packageRoot, input), "utf8");
		if (forbidden.test(source.replace(BRAND, ""))) fail(`forbidden source dependency in ${input}`);
	}
}
const artifacts = new Map(
	compiled.outputFiles.map((file) => [relative(packageRoot, file.path), Buffer.from(file.contents)]),
);
const bundle = (file) => artifacts.get(file).toString("utf8");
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
		"research_answer_sources",
		"research_status",
		"connector_list",
		"connector_get",
		"research_zotero_status",
		"web_search",
		"fetch_content",
		"literature_search",
	],
};
for (const [file, names] of Object.entries(TOOLS))
	for (const name of names)
		if (!bundle(file).includes(JSON.stringify(name))) fail(`${file} is missing ${name}`);
// The bot entry only reads: it may import no write API of the filesystem and no child process.
// Every fs API that can change the disk counts, including the ones that write through a handle
// (`open`) or that only remove (`unlink`, `truncate`, `rmdir`).
const WRITE_APIS = new Set([
	"appendFile",
	"chmod",
	"chown",
	"copyFile",
	"cp",
	"createWriteStream",
	"exec",
	"execFile",
	"link",
	"lchmod",
	"lchown",
	"lutimes",
	"mkdir",
	"mkdtemp",
	"open",
	"rename",
	"rm",
	"rmdir",
	"spawn",
	"symlink",
	"truncate",
	"unlink",
	"utimes",
	"writeFile",
]);
const readOnlyBundle = bundle("dist/index.readonly.mjs");
if (/from\s*["']node:child_process["']|import\s*\*\s*as\s*\w+\s*from\s*["']node:fs/u.test(readOnlyBundle))
	fail("dist/index.readonly.mjs imports child processes or all of node:fs");
// A default, `promises`, dynamic or required node:fs hides every write API behind a property access.
if (
	/import\s+[A-Za-z_$][\w$]*\s*from\s*["']node:fs(?:\/promises)?["']/u.test(readOnlyBundle) ||
	/import\s*\{[^}]*\bpromises\b[^}]*\}\s*from\s*["']node:fs["']/u.test(readOnlyBundle) ||
	/(?:require|import)\s*\(\s*["']node:(?:fs|child_process)(?:\/promises)?["']\s*\)/u.test(readOnlyBundle)
)
	fail("dist/index.readonly.mjs imports node:fs as a whole");
for (const [, names] of readOnlyBundle.matchAll(
	/import\s*\{([^}]*)\}\s*from\s*["']node:fs(?:\/promises)?["']/gu,
))
	for (const name of names.split(",").map((item) => item.trim().split(/\s+as\s+/u)[0]))
		if (WRITE_APIS.has(name.replace(/Sync$/u, ""))) fail(`dist/index.readonly.mjs imports ${name}`);
for (const marker of ["drone-connector-receipt/v1", "browser-navigation"])
	if (!bundle("dist/lib.mjs").includes(JSON.stringify(marker))) fail(`dist/lib.mjs is missing ${marker}`);

async function filesUnder(root, prefix = "") {
	const files = [];
	for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
		const path = join(prefix, entry.name);
		if (entry.isDirectory()) files.push(...(await filesUnder(root, path)));
		else if (entry.isFile()) files.push(path);
	}
	return files.sort();
}
const temporary = await mkdtemp(join(tmpdir(), "pi-research-types-"));
try {
	const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
	execFileSync(process.execPath, [tsc, "--project", "tsconfig.build.json", "--outDir", temporary], {
		cwd: packageRoot,
		stdio: "pipe",
	});
	for (const file of await filesUnder(temporary))
		artifacts.set(`dist/types/${file}`, await readFile(join(temporary, file)));
} finally {
	await rm(temporary, { recursive: true, force: true });
}
const inputHash = createHash("sha256");
const buildInputs = [
	...new Set([
		...inputs,
		...(await filesUnder(join(packageRoot, "src")).then((files) => files.map((file) => `src/${file}`))),
		"package.json",
		"tsconfig.build.json",
		"scripts/build.mjs",
	]),
].sort();
for (const file of buildInputs)
	inputHash
		.update(file)
		.update("\0")
		.update(await readFile(resolve(packageRoot, file)))
		.update("\0");
const outputs = Object.fromEntries(
	[...artifacts].sort(([a], [b]) => a.localeCompare(b)).map(([file, bytes]) => [file, sha256(bytes)]),
);
const buildManifest = {
	version: 1,
	generator: "packages/pi-research/scripts/build.mjs",
	inputsSha256: inputHash.digest("hex"),
	outputs,
};
const manifestPath = join(packageRoot, "build-manifest.json");
if (checkOnly) {
	for (const [file, bytes] of artifacts) {
		if (!(await readFile(join(packageRoot, file))).equals(bytes))
			fail(`${file} differs from a clean rebuild`);
	}
	const actualFiles = await filesUnder(join(packageRoot, "dist"));
	if (actualFiles.length !== artifacts.size) fail("dist contains stale artifacts");
	const current = JSON.parse(await readFile(manifestPath, "utf8"));
	if (JSON.stringify(current) !== JSON.stringify(buildManifest))
		fail("build-manifest.json is stale; run npm run build");
} else {
	await rm(join(packageRoot, "dist"), { recursive: true, force: true });
	for (const [file, bytes] of artifacts) {
		await mkdir(dirname(join(packageRoot, file)), { recursive: true });
		await writeFile(join(packageRoot, file), bytes);
	}
	await writeFile(manifestPath, `${JSON.stringify(buildManifest, null, 2)}\n`);
}
console.log(`pi-research source artifacts ${checkOnly ? "match a clean rebuild" : "built"}`);
