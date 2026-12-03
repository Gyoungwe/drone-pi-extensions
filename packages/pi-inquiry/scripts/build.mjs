import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url),
	root = resolve(import.meta.dirname, ".."),
	check = process.argv.includes("--check");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex"),
	inputs = {},
	outputs = {};
async function output(name, bytes) {
	outputs[name] = hash(bytes);
	if (check) return;
	await mkdir(join(root, "dist"), { recursive: true });
	await writeFile(join(root, name), bytes);
}
// The read-only entry is what bot sessions load: it must not reach any write or process API.
const WRITE_APIS = [
	"writeFile",
	"writeFileSync",
	"rename",
	"rm",
	"rmSync",
	"mkdir",
	"mkdirSync",
	"appendFile",
	"link",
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
for (const [entry, name] of [
	["index", "index"],
	["index.readonly", "index.readonly"],
	["lib", "lib"],
]) {
	const result = await build({
		absWorkingDir: root,
		entryPoints: [`src/${entry}.ts`],
		bundle: true,
		minify: true,
		platform: "node",
		format: "esm",
		write: false,
		metafile: true,
		logLevel: "silent",
		plugins: [
			{
				name: "packaged-sqlite-wasm",
				setup(builder) {
					builder.onResolve({ filter: /^sql\.js$/ }, () => ({
						path: "./sql-wasm.cjs",
						external: true,
					}));
				},
			},
		],
	});
	const text = result.outputFiles[0].text;
	if (/(?:from|import\s*\(|require\s*\()\s*"(?:@gyoungwe\/|@earendil-works\/|electron)/u.test(text))
		throw new Error(`dist/${name}.mjs imports a package it must inline or never use`);
	if (name === "index.readonly") assertReadOnlyBundle(`dist/${name}.mjs`, text);
	for (const input of Object.keys(result.metafile.inputs).sort())
		inputs[input] = hash(await readFile(resolve(root, input)));
	await output(`dist/${name}.mjs`, result.outputFiles[0].contents);
}
for (const [source, target] of [
	["sql.js/dist/sql-wasm.js", "sql-wasm.cjs"],
	["sql.js/dist/sql-wasm.wasm", "sql-wasm.wasm"],
	["sql.js/LICENSE", "SQLJS-LICENSE"],
]) {
	const path =
			source === "sql.js/LICENSE"
				? resolve(dirname(require.resolve("sql.js/dist/sql-wasm.js")), "../LICENSE")
				: require.resolve(source),
		bytes = await readFile(path);
	inputs[source] = hash(bytes);
	await output(`dist/${target}`, bytes);
}
const manifest =
	JSON.stringify(
		{
			version: 1,
			generator: "packages/pi-inquiry/scripts/build.mjs",
			inputs,
			outputs,
		},
		null,
		2,
	) + "\n";
if (check) {
	if ((await readFile(join(root, "build-manifest.json"), "utf8")) !== manifest)
		throw new Error("Stale Inquiry build manifest");
} else await writeFile(join(root, "build-manifest.json"), manifest);
console.log(`Inquiry canonical artifacts ${check ? "verified" : "built"}`);
