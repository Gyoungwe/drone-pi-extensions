import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { installPackedPlugins } from "../packed-plugins.mjs";
import { loadPiPackage } from "../pi-extension-load.mjs";

const execFileAsync = promisify(execFile);

export async function packTarball(packageRoot, destinationDir, { env } = {}) {
	const packed = await execFileAsync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", destinationDir],
		{ cwd: packageRoot, maxBuffer: 8 * 1024 * 1024, ...(env ? { env } : {}) },
	);
	const metadata = JSON.parse(packed.stdout.trim())[0];
	assert(metadata?.filename?.endsWith(".tgz"), "npm pack did not produce a tarball");
	return { metadata, filename: metadata.filename, tarball: join(destinationDir, metadata.filename) };
}

export async function checkTypeScriptConsumer({
	installRoot,
	repoRoot,
	source,
	allowImportingTsExtensions = false,
	env,
}) {
	await writeFile(join(installRoot, "consumer.ts"), source);
	await writeFile(
		join(installRoot, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "NodeNext",
				moduleResolution: "NodeNext",
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				...(allowImportingTsExtensions ? { allowImportingTsExtensions: true } : {}),
				types: ["node"],
				typeRoots: [join(repoRoot, "node_modules/@types")],
			},
			files: ["consumer.ts"],
		}),
	);
	await execFileAsync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", installRoot], {
		cwd: installRoot,
		...(env ? { env } : {}),
	});
}

/** Pack a package tarball, clean-install it in a temp prefix, load via Pi, and clean up afterward. */
export async function withPackedInstall({ packageRoot, packageName, prefix, tempBase, env }, callback) {
	const repoRoot = resolve(packageRoot, "../..");
	if (tempBase) await mkdir(tempBase, { recursive: true });
	const temp = await mkdtemp(join(tempBase ?? tmpdir(), prefix));
	const installRoot = join(temp, "install");
	await mkdir(installRoot, { recursive: true });
	try {
		const { metadata, filename, tarball } = await packTarball(packageRoot, temp, { env });
		await installPackedPlugins(installRoot, [tarball]);
		const packageDir = join(installRoot, "node_modules", ...packageName.split("/"));
		const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
		return await callback({
			temp,
			repoRoot,
			installRoot,
			packageDir,
			tarball,
			filename,
			metadata,
			packageJson,
			tools,
		});
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}
