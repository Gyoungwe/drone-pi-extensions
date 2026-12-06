import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export const PROCESS_APIS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];

export const WRITE_APIS = [
	"writeFile",
	"writeFileSync",
	"rename",
	"renameSync",
	"rm",
	"rmSync",
	"rmdir",
	"rmdirSync",
	"mkdir",
	"mkdirSync",
	"mkdtemp",
	"mkdtempSync",
	"appendFile",
	"appendFileSync",
	"link",
	"linkSync",
	"symlink",
	"symlinkSync",
	"unlink",
	"unlinkSync",
	"copyFile",
	"copyFileSync",
	"cp",
	"cpSync",
	"chmod",
	"chmodSync",
	"chown",
	"chownSync",
	"lchmod",
	"lchmodSync",
	"lchown",
	"lchownSync",
	"lutimes",
	"lutimesSync",
	"utimes",
	"utimesSync",
	"truncate",
	"truncateSync",
	"createWriteStream",
	...PROCESS_APIS,
];

const OPEN_APIS = ["open", "openSync"];
const WRITE_SET = new Set(WRITE_APIS);
const WRITE_WITH_OPEN_SET = new Set([...WRITE_APIS, ...OPEN_APIS]);
const PROCESS_SET = new Set(PROCESS_APIS);

export function deniedFsOrProcessImports(text, allowWrites = false, forbidOpen = false) {
	const denied = [];
	const blocked = allowWrites ? PROCESS_SET : forbidOpen ? WRITE_WITH_OPEN_SET : WRITE_SET;
	for (const match of text.matchAll(
		/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?(fs|fs\/promises|child_process)["']/gu,
	)) {
		if (match[2] === "child_process") denied.push("child_process");
		const imported = match[1].split(",").map((part) => part.trim().split(/\s+as\s+/u)[0]);
		denied.push(...imported.filter((item) => blocked.has(item)));
	}
	if (/import\s+[\w*\s,]+\s+from\s*["'](?:node:)?child_process["']/u.test(text)) denied.push("child_process");
	return denied;
}

export async function assertReadOnlyBundle({
	name,
	text,
	root,
	metaInputs = [],
	allowWriters = new Set(),
	skipNodeModules = false,
	strictBundleFs = false,
	forbidOpen = false,
}) {
	for (const input of metaInputs) {
		if (skipNodeModules && (input.startsWith("node_modules/") || input.includes("/node_modules/"))) continue;
		const normalized = input.replace(/^.*node_modules\//u, "node_modules/");
		const allowed = allowWriters.has(input) || allowWriters.has(normalized);
		const denied = deniedFsOrProcessImports(
			await readFile(resolve(root, input), "utf8"),
			allowed,
			forbidOpen,
		);
		if (denied.length) throw new Error(`${name}: ${input} imports write/process APIs: ${denied.join(", ")}`);
	}
	const bundleDenied = deniedFsOrProcessImports(text, allowWriters.size > 0, forbidOpen);
	if (bundleDenied.length) throw new Error(`${name} imports write/process APIs: ${bundleDenied.join(", ")}`);
	if (strictBundleFs) {
		if (
			/import\s+\*\s+as\s+\w+\s+from\s*["'](?:node:)?fs/u.test(text) ||
			/import\s+[A-Za-z_$][\w$]*\s+from\s*["'](?:node:)?fs(?:\/promises)?["']/u.test(text) ||
			/import\s*\{[^}]*\bpromises\b[^}]*\}\s*from\s*["'](?:node:)?fs["']/u.test(text)
		) {
			throw new Error(`${name} imports node:fs as a whole`);
		}
	}
	if (/(?:require\(|import\()\s*["'](?:node:)?(?:fs|fs\/promises|child_process)/u.test(text)) {
		throw new Error(`${name} loads fs or child_process dynamically`);
	}
}

export function assertBundleImports(
	name,
	text,
	{
		forbidPi = false,
		forbiddenPattern = /(?:from|import\s*\(|require\s*\()\s*["'](?:@gyoungwe\/|electron|@drone\/)/u,
	} = {},
) {
	if (forbiddenPattern.test(text)) throw new Error(`${name} imports a package it must inline or never use`);
	if (forbidPi && /(?:from|import\s*\(|require\s*\()\s*["']@earendil-works\//u.test(text))
		throw new Error(`${name} must not import @earendil-works/*`);
}

export async function collectFiles(directory) {
	const files = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...(await collectFiles(path)));
		else if (entry.isFile()) files.push(path);
	}
	return files.sort();
}

export async function digestInputFiles(baseDir, inputPaths) {
	const digest = createHash("sha256");
	for (const input of [...new Set(inputPaths)].sort()) {
		digest.update(input.replaceAll("\\", "/")).update("\0");
		const candidate = resolve(baseDir, input);
		if (existsSync(candidate)) digest.update(await readFile(candidate));
		digest.update("\0");
	}
	return digest.digest("hex");
}

export async function syncBuildManifest(manifestPath, manifestObj, { check, indent = 2, staleMessage }) {
	const serialized = `${JSON.stringify(manifestObj, null, indent)}\n`;
	if (check) {
		if ((await readFile(manifestPath, "utf8")) !== serialized) throw new Error(staleMessage);
		return;
	}
	await mkdir(dirname(manifestPath), { recursive: true });
	await writeFile(manifestPath, serialized);
}

async function compileEntryGroups({ root, splitting, sharedItems, roItems, baseBuildOpts, onFile }) {
	const allInputs = new Set();
	const runSingle = async (item) => {
		const result = await build({ ...baseBuildOpts, entryPoints: [item.entry] });
		const metaInputs = Object.keys(result.metafile.inputs).sort();
		for (const input of metaInputs) allInputs.add(input);
		await onFile(item.out, result.outputFiles[0], metaInputs);
	};
	if (splitting && sharedItems.length > 1 && sharedItems.every((i) => i.out.startsWith("dist/"))) {
		const entryPoints = Object.fromEntries(sharedItems.map((i) => [basename(i.out, ".mjs"), i.entry]));
		const result = await build({
			...baseBuildOpts,
			entryPoints,
			outdir: "dist",
			splitting: true,
			chunkNames: "chunks/[name]-[hash]",
			outExtension: { ".js": ".mjs" },
		});
		const metaInputs = Object.keys(result.metafile.inputs).sort();
		for (const input of metaInputs) allInputs.add(input);
		for (const file of result.outputFiles) {
			await onFile(relative(root, file.path).replaceAll("\\", "/"), file, metaInputs);
		}
	} else {
		for (const item of sharedItems) await runSingle(item);
	}
	for (const item of roItems) await runSingle(item);
	return allInputs;
}

/** Shared esbuild + guard + build-manifest runner for single-package pure Pi extensions. */
export async function buildPackageEntries({
	root,
	check = process.argv.includes("--check"),
	label,
	generator,
	entries,
	esbuildOptions = {},
	splitting = true,
	prefixTsNoCheck = false,
	forbidPiEntries = new Set(),
	forbiddenPattern,
	readOnlyEntry = "dist/index.readonly.mjs",
	readOnlyOptions = {},
	extraArtifacts = [],
	manifestIndent = 2,
	staleMessage = `${label} generated artifacts are stale; run npm run build`,
	checkOutputMatch = false,
}) {
	const outputs = {};
	const writeArtifact = async (name, bytes) => {
		outputs[name] = sha256(bytes);
		const fullPath = join(root, name);
		if (check) {
			if (checkOutputMatch && !(await readFile(fullPath)).equals(Buffer.from(bytes))) {
				throw new Error(`${label} ${name} is stale; run npm run build`);
			}
			return;
		}
		await mkdir(dirname(fullPath), { recursive: true });
		await writeFile(fullPath, bytes);
	};

	const normalized = entries.map((item) => ({
		entry: typeof item === "string" ? `src/${item}.ts` : item.entry,
		out: typeof item === "string" ? `dist/${item}.mjs` : item.out,
	}));
	if (!check) await rm(join(root, "dist/chunks"), { recursive: true, force: true });

	const allInputs = await compileEntryGroups({
		root,
		splitting,
		sharedItems: normalized.filter((item) => item.out !== readOnlyEntry),
		roItems: normalized.filter((item) => item.out === readOnlyEntry),
		baseBuildOpts: {
			absWorkingDir: root,
			bundle: true,
			platform: "node",
			format: "esm",
			minify: true,
			keepNames: true,
			write: false,
			metafile: true,
			logLevel: "silent",
			...esbuildOptions,
		},
		onFile: async (outName, rawFile, metaInputs) => {
			const text =
				prefixTsNoCheck && !rawFile.text.startsWith("// @ts-nocheck")
					? `// @ts-nocheck\n${rawFile.text}`
					: rawFile.text;
			const bytes = prefixTsNoCheck ? Buffer.from(text, "utf8") : rawFile.contents;
			assertBundleImports(outName, text, {
				forbidPi: forbidPiEntries.has(outName),
				...(forbiddenPattern ? { forbiddenPattern } : {}),
			});
			if (outName === readOnlyEntry) {
				await assertReadOnlyBundle({ name: outName, text, root, metaInputs, ...readOnlyOptions });
			}
			await writeArtifact(outName, bytes);
		},
	});

	for (const extra of extraArtifacts) {
		allInputs.add(relative(root, extra.sourcePath));
		await writeArtifact(extra.out, await readFile(extra.sourcePath));
	}
	if (!check && existsSync(join(root, "tsconfig.build.json"))) {
		const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
		execFileSync(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")], {
			cwd: root,
			stdio: "inherit",
		});
	}
	const sortedOutputs = Object.fromEntries(Object.entries(outputs).sort(([a], [b]) => a.localeCompare(b)));
	await syncBuildManifest(
		join(root, "build-manifest.json"),
		{
			version: 1,
			generator,
			inputsSha256: await digestInputFiles(root, [...allInputs]),
			outputs: sortedOutputs,
		},
		{ check, indent: manifestIndent, staleMessage },
	);
	console.log(`${label} artifacts ${check ? "are up to date" : "built"}`);
}
