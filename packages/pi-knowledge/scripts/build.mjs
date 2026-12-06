#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { build } from "esbuild";
import { collectFiles, sha256, syncBuildManifest } from "../../../scripts/lib/package-build.mjs";
import { readOnlyWriteImports } from "./write-scan.mjs";

const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const checkOnly = process.argv.includes("--check");
const NODE_REQUIRE =
	'import { createRequire as __piKnowledgeCreateRequire } from "node:module";\nconst require = __piKnowledgeCreateRequire(import.meta.url);';
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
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

if (packageJson.name !== "@gyoungwe/pi-knowledge") fail(`unexpected package name: ${packageJson.name}`);
if (packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"] !== ">=1.1.0 <2.0.0")
	fail("Pi peer dependency must remain >=1.1.0 <2.0.0");

if (!checkOnly) {
	await rm(join(packageRoot, "dist"), { recursive: true, force: true });
	await rm(join(packageRoot, "lib"), { recursive: true, force: true });
	await mkdir(join(packageRoot, "dist"), { recursive: true });
	await mkdir(join(packageRoot, "lib/knowledge/runtime"), { recursive: true });
	for (const [entry, output] of [
		["src/index.readonly.ts", "dist/index.readonly.mjs"],
		["src/extension/knowledge-worker.ts", "lib/knowledge/runtime/worker.mjs"],
	]) {
		await build({
			entryPoints: [join(packageRoot, entry)],
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node20",
			outfile: join(packageRoot, output),
			minify: true,
			keepNames: true,
			sourcemap: false,
			banner: { js: `// @ts-nocheck\n${NODE_REQUIRE}` },
			external: ["node:*"],
		});
	}
	await build({
		entryPoints: {
			index: join(packageRoot, "src/index.ts"),
			lib: join(packageRoot, "src/lib.ts"),
		},
		outdir: join(packageRoot, "dist"),
		bundle: true,
		splitting: true,
		chunkNames: "chunks/[name]-[hash]",
		outExtension: { ".js": ".mjs" },
		format: "esm",
		platform: "node",
		target: "node20",
		minify: true,
		keepNames: true,
		sourcemap: false,
		banner: { js: `// @ts-nocheck\n${NODE_REQUIRE}` },
		external: ["node:*"],
	});
	execFileSync(
		join(workspaceRoot, "node_modules/.bin/tsc"),
		["-p", join(packageRoot, "tsconfig.build.json")],
		{
			cwd: packageRoot,
			stdio: "inherit",
		},
	);
}

for (const [, output] of ENTRIES) {
	const text = await readFile(await ensureFile(output), "utf8");
	if (
		/(?:from|import\s*\(|require\s*\()\s*["'](?:electron|@drone\/(?:backend|desktop)|@gyoungwe\/[^"']*|@earendil-works\/[^"']+)["']/u.test(
			text,
		)
	)
		fail(`${output} contains a forbidden host import`);
	if (/(?:from|import\s*\(|require\s*\()["'](?:\.\.\/){2,}/u.test(text))
		fail(`${output} contains a package-boundary relative import`);
}
const { scanned, offenders } = await readOnlyWriteImports(packageRoot);
if (!scanned.includes("src/index.readonly.ts")) fail("read-only write scan did not reach the entry source");
if (offenders.length) fail(`read-only entry reaches write APIs:\n${offenders.join("\n")}`);

const skills = [];
for (const name of expectedSkills) {
	const relativePath = `skills/${name}/SKILL.md`;
	await ensureFile(relativePath);
	skills.push(relativePath);
}

const sourceFiles = (await collectFiles(join(packageRoot, "src"))).filter((path) => path.endsWith(".ts"));
const sourceDigest = createHash("sha256");
for (const path of sourceFiles) {
	const name = relative(packageRoot, path).replaceAll("\\", "/");
	const bytes = await readFile(path);
	sourceDigest.update(name).update("\0").update(bytes).update("\0");
}
const knowledgeSourceSha256 = sourceDigest.digest("hex");
await syncBuildManifest(
	join(packageRoot, "lib/knowledge/runtime/.knowledge-worker-manifest.json"),
	{
		version: 1,
		generator: "packages/pi-knowledge/scripts/build.mjs",
		output: "worker.mjs",
		source: "src/extension/knowledge-worker.ts",
		inputsSha256: knowledgeSourceSha256,
		knowledgeSourceSha256,
		outputSha256: sha256(await readFile(await ensureFile("lib/knowledge/runtime/worker.mjs"))),
	},
	{
		check: checkOnly,
		indent: "\t",
		staleMessage: "[pi-knowledge build] .knowledge-worker-manifest.json is stale; run npm run build",
	},
);

const outputHashes = Object.fromEntries(
	await Promise.all(outputs.map(async (rel) => [rel, sha256(await readFile(await ensureFile(rel)))])),
);
await syncBuildManifest(
	join(packageRoot, "build-manifest.json"),
	{
		version: 1,
		generator: "packages/pi-knowledge/scripts/build.mjs",
		artifactSource: "source",
		inputsSha256: knowledgeSourceSha256,
		outputs: outputHashes,
		skills,
	},
	{
		check: checkOnly,
		indent: "\t",
		staleMessage: "[pi-knowledge build] build-manifest.json is stale; run npm run build",
	},
);
console.log(
	checkOnly
		? "pi-knowledge source artifacts are up to date"
		: "built pi-knowledge source artifacts and refreshed build-manifest.json",
);
