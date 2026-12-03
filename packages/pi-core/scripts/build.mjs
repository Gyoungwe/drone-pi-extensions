#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const check = process.argv.includes("--check");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inputs = {};
const outputs = {};

// The read-only entry is what bot sessions load: it must not reach any write or process API.
const WRITE_APIS = [
	"writeFile",
	"writeFileSync",
	"rename",
	"renameSync",
	"rm",
	"rmSync",
	"mkdir",
	"mkdirSync",
	"appendFile",
	"appendFileSync",
	"unlink",
	"unlinkSync",
	"spawn",
	"spawnSync",
	"execFile",
];

function assertReadOnlyBundle(name, text) {
	for (const match of text.matchAll(
		/import\s*\{([^}]*)\}\s*from\s*"(?:node:)?(fs|fs\/promises|child_process)"/gu,
	)) {
		const imported = match[1].split(",").map((part) => part.trim().split(/\s+as\s+/u)[0]);
		const forbidden = imported.filter((item) => WRITE_APIS.includes(item));
		if (forbidden.length || match[2] === "child_process")
			throw new Error(`${name} imports write/process APIs: ${forbidden.join(", ") || match[2]}`);
	}
	if (/(?:require\(|import\()\s*"(?:node:)?(?:fs|child_process)/u.test(text))
		throw new Error(`${name} loads fs or child_process dynamically`);
}

function assertImports(name, text) {
	if (/(?:from|import\s*\(|require\s*\()\s*"(?:@gyoungwe\/|electron|@drone\/)/u.test(text))
		throw new Error(`${name} imports a package it must inline or never use`);
	// Only the extension entries may import the Pi peer; the library stays usable without Pi.
	if (name === "dist/lib.mjs" && /(?:from|import\s*\()\s*"@earendil-works\//u.test(text))
		throw new Error("dist/lib.mjs must not import Pi");
}

async function output(name, bytes) {
	outputs[name] = hash(bytes);
	if (check) return;
	await mkdir(join(root, "dist"), { recursive: true });
	await writeFile(join(root, name), bytes);
}

for (const entry of ["index", "index.readonly", "lib", "task-runtime/pdf-worker"]) {
	const name = `dist/${entry.replace("task-runtime/", "")}.mjs`;
	const result = await build({
		absWorkingDir: root,
		entryPoints: [`src/${entry}.ts`],
		bundle: true,
		minify: true,
		keepNames: true,
		platform: "node",
		format: "esm",
		write: false,
		metafile: true,
		logLevel: "silent",
		external: ["@earendil-works/*"],
		// The PDF worker is a sibling file of the bundle that starts it.
		define: { "import.meta.worker": JSON.stringify("./pdf-worker.mjs") },
	});
	const text = result.outputFiles[0].text;
	assertImports(name, text);
	if (name === "dist/index.readonly.mjs") assertReadOnlyBundle(name, text);
	for (const input of Object.keys(result.metafile.inputs).sort())
		inputs[input.replace(/^.*node_modules\//u, "node_modules/")] = hash(await readFile(resolve(root, input)));
	await output(name, result.outputFiles[0].contents);
}

const manifest = `${JSON.stringify({ version: 1, generator: "packages/pi-core/scripts/build.mjs", inputs, outputs }, null, 2)}\n`;
if (check) {
	if ((await readFile(join(root, "build-manifest.json"), "utf8")) !== manifest)
		throw new Error("pi-core generated artifacts are stale; run npm run build");
} else await writeFile(join(root, "build-manifest.json"), manifest);
console.log(`pi-core artifacts ${check ? "are up to date" : "built"}`);
