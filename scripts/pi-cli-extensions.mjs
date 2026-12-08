#!/usr/bin/env node

// Real Pi CLI regression for pure Pi extensions (docs/PI-EXTENSION-CONVENTIONS.md):
// pack each package, `pi install` the unpacked tarball into an isolated HOME, then run
// `pi -p` once: call one read-only tool per package with real arguments, and every other
// read-only tool to prove plain Pi can reach it. The model is Pi's faux provider
// (scripts/fixtures/pi-cli-probe-extension.mjs), so no network or credentials are used.
// PI_CLI_BIN selects the Pi executable; the default is the workspace's locked Pi.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
		pkg: "pi-knowledge",
		name: "knowledge_status",
		arguments: {},
		expect: /"v": 1, "status": "unconfigured"/,
	},
	{
		pkg: "pi-evidence",
		name: "evidence_validate_manifest",
		arguments: { manifest: { version: 1, entries: [manifestEntry] } },
		expect: /"v": 1, "valid": true/,
	},
	{
		pkg: "pi-inquiry",
		name: "inquiry_read",
		arguments: { action: "status" },
		expect: /"v":1,"state":"needs-binding"/,
	},
	{
		pkg: "pi-discovery",
		name: "discovery_status",
		arguments: {},
		expect: /"v":1,"scope":\{"kind":"session"/,
	},
	{ pkg: "pi-core", name: "workbench_status", arguments: {}, expect: /"v": 1, "todos": \[\]/ },
	{ pkg: "pi-bots", name: "bot_roster", arguments: {}, expect: /"v":1,"activeBotId":"main"/ },
	{ pkg: "pi-lab-tools", name: "ssh_hosts", arguments: {}, expect: /No SSH hosts are configured\./ },
	{
		pkg: "pi-research",
		name: "connector_get",
		arguments: { id: "zotero" },
		expect: /"v": 1, "contractVersion": 1/,
	},
	{
		pkg: "pi-studio",
		name: "studio_check",
		arguments: { query: "probe" },
		expect: /Recommended carrier:/,
	},
];

const domainPackages = new Set([
	"pi-analysis",
	"pi-evidence",
	"pi-inquiry",
	"pi-discovery",
	"pi-knowledge",
	"pi-research",
]);

/** Read-only tools the unpacked packages register, split into direct vs deferred via Pi's loader. */
async function readOnlyToolNames(work, packages) {
	const direct = [];
	const deferred = [];
	for (const { pkg } of packages) {
		const loadDir = join(work, `${pkg}-load`);
		await mkdir(loadDir);
		const { tools } = await loadPiPackage(join(work, pkg), loadDir);
		for (const { definition } of tools) {
			if (domainPackages.has(pkg)) {
				assert.equal(definition.exposure, "deferred", `${pkg}:${definition.name} must be deferred`);
				assert.match(
					definition.namespace?.name ?? "",
					/^domain\./u,
					`${pkg}:${definition.name} must use domain.<id> namespace`,
				);
			} else if (pkg === "pi-studio") {
				assert.equal(definition.exposure, "deferred", `${pkg}:${definition.name} must be deferred`);
				assert.equal(
					definition.namespace?.name ?? "",
					"pi-studio",
					`${pkg}:${definition.name} must use pi-studio namespace`,
				);
			} else if (pkg === "pi-lab-tools") {
				const expectedExposure = definition.name === "show_image" ? "direct" : "deferred";
				assert.equal(
					definition.exposure,
					expectedExposure,
					`${pkg}:${definition.name} must be ${expectedExposure}`,
				);
				assert.match(
					definition.namespace?.name ?? "",
					/^domain\./u,
					`${pkg}:${definition.name} must use domain.<id> namespace`,
				);
			}
			if (definition.annotations?.readOnlyHint === true) {
				(definition.exposure === "deferred" || definition.defaultActive === false ? deferred : direct).push(
					definition.name,
				);
			}
		}
	}
	return { direct, deferred };
}

/**
 * Bot sessions select only `dist/index.readonly.mjs` through the settings package filter (conventions
 * section 5). For each read/write package: its read tool still answers, its write tool is not found.
 */
const readOnlySessions = [
	{ pkg: "pi-inquiry", read: "inquiry_read", args: { action: "status" }, write: "inquiry_bind" },
	{ pkg: "pi-discovery", read: "discovery_status", args: {}, write: "discovery_bind_workspace" },
	{ pkg: "pi-knowledge", read: "knowledge_status", args: {}, write: "research_update_topic" },
	{ pkg: "pi-analysis", read: "analysis_list_adapters", args: {}, write: "analysis_run" },
	{
		pkg: "pi-evidence",
		read: "evidence_validate_manifest",
		args: { manifest: { version: 1, entries: [manifestEntry] } },
		write: "evidence_capture",
	},
	{ pkg: "pi-core", read: "workbench_status", args: {}, write: "todo" },
	{ pkg: "pi-bots", read: "bot_roster", args: {}, write: "handoff_candidates" },
	{ pkg: "pi-lab-tools", read: "ssh_hosts", args: {}, write: "ssh" },
	{ pkg: "pi-research", read: "research_status", args: {}, write: "research_loop" },
];
/**
 * pi-core's memory_save (T758): plain Pi loads both entries and uses the full entry's copy, which
 * saves without an identity; a bot session loads only the read-only entry, whose copy registers at
 * `session_start` and, with no harness identity, reads but refuses to save.
 */
const memoryNote = { type: "feedback", name: "Probe note", body: "Probe body" };
function probeLines(stdout, name) {
	return stdout.split("\n").filter((item) => item.startsWith(`PROBE ${name} `));
}

async function readOnlySessionRun({ env, project, probe, memoryFile }) {
	const file = join(env.PI_CODING_AGENT_DIR, "settings.json");
	const settings = JSON.parse(await readFile(file, "utf8"));
	const filtered = readOnlySessions.map(({ pkg }) => pkg);
	settings.packages = settings.packages.map((entry) => {
		const source = typeof entry === "string" ? entry : entry.source;
		return filtered.some((pkg) => source.endsWith(pkg))
			? { source, extensions: ["dist/index.readonly.mjs"] }
			: entry;
	});
	await writeFile(file, JSON.stringify(settings, null, 2));
	const calls = readOnlySessions.flatMap(({ read, args, write }) => [
		{ name: read, arguments: args },
		{ name: write, arguments: {} },
	]);
	calls.push({ name: "memory_save", arguments: memoryNote });
	calls.push({ name: "memory_save", arguments: { action: "read", file: memoryFile } });
	const args = ["-p", "--no-session", "-e", probe, "--provider", "pi-cli-probe", "--model", "probe", "probe"];
	const activate = readOnlySessions.flatMap(({ read, write }) => [read, write]);
	const result = await run(pi, args, {
		cwd: project,
		env: {
			...env,
			PI_CLI_PROBE_CALLS: JSON.stringify(calls),
			PI_CLI_PROBE_ACTIVATE: JSON.stringify(activate),
		},
	});
	for (const { read, write } of readOnlySessions) {
		const lines = result.stdout.split("\n");
		assert.match(
			lines.find((item) => item.startsWith(`PROBE ${read} `)) ?? "",
			/ error=false /,
			result.stdout,
		);
		assert.match(lines.find((item) => item.startsWith(`PROBE ${write} `)) ?? "", /not found/u, result.stdout);
	}
	const [save, read] = probeLines(result.stdout, "memory_save");
	assert.match(save ?? "", / error=true .*without one it can only read/u, result.stdout);
	assert.match(read ?? "", / error=false .*"entry": \{ "file": "feedback_probe-note\.md"/u, result.stdout);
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
		// `pi install <dir>` installs no dependencies; npm does what `pi install npm:…` would. A registry
		// install never resolves the package's devDependencies (workspace-only ones would 404), so drop them.
		const manifestFile = join(unpacked, "package.json");
		const { devDependencies: _dev, ...manifest } = JSON.parse(await readFile(manifestFile, "utf8"));
		if (Object.keys(manifest.dependencies ?? {}).length) {
			await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
			const flags = ["--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund"];
			await run("npm", ["install", ...flags], { cwd: unpacked, env });
		}
		await run(pi, ["install", unpacked], { cwd: project, env });
	}
	const probe = join(root, "scripts/fixtures/pi-cli-probe-extension.mjs");
	const args = ["-p", "--no-session", "-e", probe, "--provider", "pi-cli-probe", "--model", "probe", "probe"];
	const readOnly = await readOnlyToolNames(work, probes);

	// 1) Unactivated plain Pi: deferred/inactive tools are hidden ("not found"), active direct tools work.
	const unactivatedCalls = probes.map(({ name, arguments: callArgs }) => ({ name, arguments: callArgs }));
	const unactivated = await run(pi, args, {
		cwd: project,
		env: { ...env, PI_CLI_PROBE_CALLS: JSON.stringify(unactivatedCalls) },
	});
	for (const { name, expect } of probes) {
		const line = unactivated.stdout.split("\n").find((item) => item.startsWith(`PROBE ${name} `));
		assert(line, `${name} was not probed in unactivated Pi:\n${unactivated.stdout}\n${unactivated.stderr}`);
		if (readOnly.direct.includes(name)) {
			assert.match(line, / error=false /, line);
			assert.match(line, expect, line);
		} else {
			assert.match(line, /not found/u, `deferred tool ${name} must stay hidden before activation: ${line}`);
		}
	}

	// 2) Activated via setActiveTools: every probed and other read-only tool is callable.
	const calls = probes.map(({ name, arguments: callArgs }) => ({ name, arguments: callArgs }));
	const allReadOnly = [...readOnly.direct, ...readOnly.deferred];
	const reachability = allReadOnly.filter((name) => !calls.some((call) => call.name === name));
	calls.push(...reachability.map((name) => ({ name, arguments: {} })));
	calls.push({ name: "memory_save", arguments: memoryNote });
	const result = await run(pi, args, {
		cwd: project,
		env: {
			...env,
			PI_CLI_PROBE_CALLS: JSON.stringify(calls),
			PI_CLI_PROBE_ACTIVATE: JSON.stringify(readOnly.deferred),
		},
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
	const [saved] = probeLines(result.stdout, "memory_save");
	assert.match(saved ?? "", / error=false Remembered: Probe note/u, result.stdout);
	const memoryFile = /\(file: ([^;]+);/u.exec(saved)?.[1];
	await readOnlySessionRun({ env, project, probe, memoryFile });
	const version = (await run(pi, ["--version"], { env })).stdout.trim();
	console.log(
		JSON.stringify({ pi: version, command: ["pi", ...args], tools: calls.map((call) => call.name) }),
	);
} finally {
	await rm(work, { recursive: true, force: true });
}
