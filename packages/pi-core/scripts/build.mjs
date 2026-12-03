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

// The read-only entry is what bot sessions load. Its only writers are the memory store modules,
// reached through the identity-limited memory_save (T758); no other module may import a write API,
// and none may reach a process API.
const READ_ONLY_WRITERS = new Set([
	"src/memory/files.ts",
	"src/memory/migrate.ts",
	"src/memory/revisions.ts",
]);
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
const PROCESS_APIS = ["spawn", "spawnSync", "execFile"];

function deniedImports(text, allowWrites) {
	const denied = [];
	for (const match of text.matchAll(
		/import\s*\{([^}]*)\}\s*from\s*"(?:node:)?(fs|fs\/promises|child_process)"/gu,
	)) {
		if (match[2] === "child_process") denied.push("child_process");
		const imported = match[1].split(",").map((part) => part.trim().split(/\s+as\s+/u)[0]);
		denied.push(...imported.filter((item) => (allowWrites ? PROCESS_APIS : WRITE_APIS).includes(item)));
	}
	return denied;
}

async function assertReadOnlyBundle(name, text, inputs) {
	for (const input of inputs) {
		const denied = deniedImports(await readFile(resolve(root, input), "utf8"), READ_ONLY_WRITERS.has(input));
		if (denied.length) throw new Error(`${name}: ${input} imports write/process APIs: ${denied.join(", ")}`);
	}
	if (deniedImports(text, true).length) throw new Error(`${name} imports process APIs`);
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
	if (name === "dist/index.readonly.mjs")
		await assertReadOnlyBundle(name, text, Object.keys(result.metafile.inputs));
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
