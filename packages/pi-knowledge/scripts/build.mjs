#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { build } from "esbuild";

const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const checkOnly = process.argv.includes("--check");
// The bundles carry CommonJS dependencies (yaml requires `process` at load); an ESM bundle
// needs a real `require` for those Node built-ins.
const NODE_REQUIRE =
	'import { createRequire as __piKnowledgeCreateRequire } from "node:module";\nconst require = __piKnowledgeCreateRequire(import.meta.url);';
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const buildManifestPath = join(packageRoot, "build-manifest.json");
const ENTRIES = [
	["src/index.ts", "dist/index.mjs"],
	["src/index.readonly.ts", "dist/index.readonly.mjs"],
	["src/lib.ts", "dist/lib.mjs"],
	["src/extension/knowledge-worker.ts", "lib/knowledge/runtime/worker.mjs"],
];
const outputs = [
	...ENTRIES.map(([, output]) => output),
	"lib/knowledge/runtime/.knowledge-worker-manifest.json",
];
const expectedSkills = ["research-vault", "research-show-me"];
/** Write APIs the read-only entry must not reach (T732 review). */
const WRITE_API = /\b(?:writeFile|rename|rm|mkdir|appendFile|spawn|cp|unlink|rmdir|link|symlink)(?:Sync)?\b/u;
/** The index cache and writer leases: the only writes the read-only entry performs, under <agentDir>/pi-knowledge. */
const READONLY_WRITE_ALLOWLIST = new Set(["src/core/worker-transport.ts", "src/core/writer-lease.ts"]);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (message) => {
	throw new Error(`[pi-knowledge build] ${message}`);
};
const ensureFile = async (relativePath) => {
	const path = join(packageRoot, relativePath);
	try {
		if (!(await stat(path)).isFile()) fail(`${relativePath} is not a file`);
	} catch (error) {
		if (error?.code === "ENOENT") fail(`${relativePath} is missing`);
		throw error;
	}
	return path;
};
const collectFiles = async (directory) => {
	const result = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) result.push(...(await collectFiles(path)));
		else result.push(path);
	}
	return result;
};

/** Every source module the read-only entry bundles, with fs/child_process write imports named. */
async function readOnlyWriteImports() {
	const result = await build({
		entryPoints: [join(packageRoot, "src/index.readonly.ts")],
		bundle: true,
		write: false,
		format: "esm",
		platform: "node",
		metafile: true,
		outdir: join(packageRoot, ".readonly-check"),
		external: ["node:*", "@earendil-works/pi-coding-agent"],
		logLevel: "silent",
	});
	const offenders = [];
	for (const input of Object.keys(result.metafile.inputs)) {
		const path = relative(packageRoot, resolve(workspaceRoot, input)).replaceAll("\\", "/");
		if (!path.startsWith("src/") || READONLY_WRITE_ALLOWLIST.has(path)) continue;
		const text = await readFile(join(packageRoot, path), "utf8");
		for (const match of text.matchAll(
			/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'](?:node:)?(fs|fs\/promises|child_process)["']/gu,
		)) {
			if (/^import\s*type/u.test(match[0])) continue;
			const names = match[1].split(",").map((name) =>
				name
					.trim()
					.split(/\s+as\s+/u)[0]
					.replace(/^type\s+/u, ""),
			);
			const writes = names.filter((name) => WRITE_API.test(name));
			if (writes.length) offenders.push(`${path}: ${writes.join(", ")}`);
		}
	}
	return offenders;
}

if (packageJson.name !== "@gyoungwe/pi-knowledge") fail(`unexpected package name: ${packageJson.name}`);
if (packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"] !== ">=1.1.0 <2.0.0")
	fail("Pi peer dependency must remain >=1.1.0 <2.0.0");

if (!checkOnly) {
	await rm(join(packageRoot, "dist"), { recursive: true, force: true });
	await rm(join(packageRoot, "lib"), { recursive: true, force: true });
	await mkdir(join(packageRoot, "dist"), { recursive: true });
	await mkdir(join(packageRoot, "lib/knowledge/runtime"), { recursive: true });
	for (const [entry, output] of ENTRIES)
		await build({
			entryPoints: [join(packageRoot, entry)],
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node20",
			outfile: join(packageRoot, output),
			minifySyntax: output !== "lib/knowledge/runtime/worker.mjs",
			minifyWhitespace: output !== "lib/knowledge/runtime/worker.mjs",
			sourcemap: false,
			banner: { js: `// @ts-nocheck\n${NODE_REQUIRE}` },
			external: ["node:*", "@earendil-works/pi-coding-agent"],
		});
	const tsc = join(workspaceRoot, "node_modules/.bin/tsc");
	execFileSync(tsc, ["-p", join(packageRoot, "tsconfig.build.json")], { cwd: packageRoot, stdio: "inherit" });
}

for (const [, output] of ENTRIES) {
	const text = (await readFile(await ensureFile(output))).toString("utf8");
	if (
		/(?:from|import\s*\(|require\s*\()\s*["'](?:electron|@drone\/(?:backend|desktop)|@gyoungwe\/plugin-api[^"']*)["']/u.test(
			text,
		)
	)
		fail(`${output} contains a forbidden host import`);
	if (/(?:from|import\s*\(|require\s*\()["'](?:\.\.\/){2,}/u.test(text))
		fail(`${output} contains a package-boundary relative import`);
}
const offenders = await readOnlyWriteImports();
if (offenders.length) fail(`read-only entry reaches write APIs:\n${offenders.join("\n")}`);

const skills = [];
for (const name of expectedSkills) {
	const relativePath = `skills/${name}/SKILL.md`;
	await ensureFile(relativePath);
	skills.push(relativePath);
}

const sourceFiles = (await collectFiles(join(packageRoot, "src")))
	.filter((path) => /\.ts$/.test(path))
	.sort();
const sourceHashes = {};
const sourceDigest = createHash("sha256");
for (const path of sourceFiles) {
	const name = relative(packageRoot, path).replaceAll("\\", "/");
	const bytes = await readFile(path);
	sourceHashes[name] = sha256(bytes);
	sourceDigest.update(name);
	sourceDigest.update("\0");
	sourceDigest.update(bytes);
	sourceDigest.update("\0");
}
const knowledgeSourceSha256 = sourceDigest.digest("hex");
const workerManifest = {
	version: 1,
	generator: "packages/pi-knowledge/scripts/build.mjs",
	output: "worker.mjs",
	source: "src/extension/knowledge-worker.ts",
	inputsSha256: knowledgeSourceSha256,
	knowledgeSourceSha256,
	outputSha256: sha256(await readFile(await ensureFile("lib/knowledge/runtime/worker.mjs"))),
};
const workerManifestPath = join(packageRoot, "lib/knowledge/runtime/.knowledge-worker-manifest.json");
const currentWorkerManifest = existsSync(workerManifestPath)
	? JSON.parse(await readFile(workerManifestPath, "utf8"))
	: null;
if (checkOnly) {
	if (JSON.stringify(currentWorkerManifest) !== JSON.stringify(workerManifest))
		fail(".knowledge-worker-manifest.json is stale; run npm run build");
} else await writeFile(workerManifestPath, `${JSON.stringify(workerManifest, null, "\t")}\n`);
const outputHashes = {};
for (const relativePath of outputs)
	outputHashes[relativePath] = sha256(await readFile(await ensureFile(relativePath)));
const next = {
	version: 1,
	generator: "packages/pi-knowledge/scripts/build.mjs",
	artifactSource: "source",
	sourceHashes,
	outputs: outputHashes,
	skills,
};
const current = existsSync(buildManifestPath) ? JSON.parse(await readFile(buildManifestPath, "utf8")) : null;
if (checkOnly) {
	if (JSON.stringify(current) !== JSON.stringify(next))
		fail("build-manifest.json is stale; run npm run build");
	console.log("pi-knowledge source artifacts are up to date");
} else {
	await writeFile(buildManifestPath, `${JSON.stringify(next, null, "\t")}\n`);
	console.log("built pi-knowledge source artifacts and refreshed build-manifest.json");
}
