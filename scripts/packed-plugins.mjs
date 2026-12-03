import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const maxBuffer = 16 * 1024 * 1024;
export const blockInternalRegistry = "--@gyoungwe:registry=http://127.0.0.1:9/";

async function rejectBundledPiRuntime(tarball) {
	const { stdout } = await run("tar", ["-tzf", tarball], { maxBuffer });
	if (stdout.split("\n").some((path) => /\/node_modules\/@earendil-works\/(?:pi-|chord\/)/u.test(path)))
		throw new Error(`${tarball} bundles part of the Pi runtime`);
}

export async function installPackedPlugins(prefix, tarballs) {
	await Promise.all(tarballs.map(rejectBundledPiRuntime));
	await run(
		"npm",
		[
			"install",
			"--prefix",
			prefix,
			"--ignore-scripts",
			"--legacy-peer-deps",
			"--no-audit",
			"--no-fund",
			"--fetch-retries=0",
			blockInternalRegistry,
			...tarballs,
		],
		{ maxBuffer },
	);
}
