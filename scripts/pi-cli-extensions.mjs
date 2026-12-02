#!/usr/bin/env node

// Real Pi CLI regression for pure Pi extensions (docs/PI-EXTENSION-CONVENTIONS.md):
// pack each package, `pi install` the unpacked tarball into an isolated HOME, then run
// `pi -p` once: call one read-only tool per package with real arguments, and every other
// read-only tool to prove plain Pi can reach it. The model is Pi's faux provider
// (scripts/fixtures/pi-cli-probe-extension.mjs), so no network or credentials are used.
// PI_CLI_BIN selects the Pi executable; the default is the workspace's locked Pi.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { loadPiPackage } from "./pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const timeout = 120_000;
/** Pi waits for stdin EOF in print mode, so every child gets a closed stdin and a deadline. */
function run(file, args, options = {}) {
	const pending = execFileAsync(file, args, { timeout, maxBuffer: 16 * 1024 * 1024, ...options });
	pending.child.stdin?.end();
	return pending;
}
const root = resolve(import.meta.dirname, "..");
const pi = process.env.PI_CLI_BIN ?? join(root, "node_modules/.bin/pi");
const manifestEntry = {
	artifactId: "probe",
	versionId: "probe-v1",
	path: "probe.txt",
	bytes: 5,
	sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
	role: "input",
	parentVersionIds: [],
};
const probes = [
	{ pkg: "pi-analysis", name: "analysis_list_adapters", arguments: {}, expect: /"v": 1, "adapters": \[/ },
	{
		pkg: "pi-evidence",
		name: "evidence_validate_manifest",
		arguments: { manifest: { version: 1, entries: [manifestEntry] } },
		expect: /"v": 1, "valid": true/,
	},
];

/** Names of every read-only tool the unpacked packages register, via Pi's resource loader. */
async function readOnlyToolNames(work, packages) {
	const names = [];
	for (const { pkg } of packages) {
		const loadDir = join(work, `${pkg}-load`);
		await mkdir(loadDir);
		const { tools } = await loadPiPackage(join(work, pkg), loadDir);
		for (const { definition } of tools)
			if (definition.annotations?.readOnlyHint === true) names.push(definition.name);
	}
	return names;
}

const work = await mkdtemp(join(tmpdir(), "pi-cli-extensions-"));
try {
	const home = join(work, "home");
	const project = join(work, "project");
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi/agent"), PI_OFFLINE: "1" };
	for (const { pkg } of probes) {
		const packed = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], {
			cwd: join(root, "packages", pkg),
		});
		const unpacked = join(work, pkg);
		await mkdir(unpacked);
		await run("tar", [
			"-xzf",
			join(work, JSON.parse(packed.stdout)[0].filename),
			"-C",
			unpacked,
			"--strip-components=1",
		]);
		await run(pi, ["install", unpacked], { cwd: project, env });
	}
	const probe = join(root, "scripts/fixtures/pi-cli-probe-extension.mjs");
	const calls = probes.map(({ name, arguments: args }) => ({ name, arguments: args }));
	// Plain Pi keeps `tool_search` off, so a `deferred` tool is "not found". Call every other
	// read-only tool with empty arguments: a validation error is fine, being unreachable is not.
	const readOnly = await readOnlyToolNames(work, probes);
	const reachability = readOnly.filter((name) => !calls.some((call) => call.name === name));
	calls.push(...reachability.map((name) => ({ name, arguments: {} })));
	const args = ["-p", "--no-session", "-e", probe, "--provider", "pi-cli-probe", "--model", "probe", "probe"];
	const result = await run(pi, args, {
		cwd: project,
		env: { ...env, PI_CLI_PROBE_CALLS: JSON.stringify(calls) },
	});
	for (const { name, expect } of probes) {
		const line = result.stdout.split("\n").find((item) => item.startsWith(`PROBE ${name} `));
		assert(line, `${name} was not called through the Pi CLI:\n${result.stdout}\n${result.stderr}`);
		assert.match(line, / error=false /, line);
		assert.match(line, expect, line);
	}
	for (const name of reachability) {
		const line = result.stdout.split("\n").find((item) => item.startsWith(`PROBE ${name} `));
		assert(line, `${name} was not called through the Pi CLI:\n${result.stdout}\n${result.stderr}`);
		assert.doesNotMatch(line, /not found/u, `${name} is unreachable in plain Pi: ${line}`);
	}
	assert.doesNotMatch(result.stderr, /conflicts with/u, result.stderr);
	const version = (await run(pi, ["--version"], { env })).stdout.trim();
	console.log(
		JSON.stringify({ pi: version, command: ["pi", ...args], tools: calls.map((call) => call.name) }),
	);
} finally {
	await rm(work, { recursive: true, force: true });
}
