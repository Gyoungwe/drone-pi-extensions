import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isInternalPackage } from "./internal-packages.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PACKAGES_ROOT = join(REPO_ROOT, "packages");

const LEGACY_SYSTEM_PROMPT_RETURN_RE =
	/(?:return\s*\{[^;{}]*\bsystemPrompt\s*:|=>\s*\(\s*\{[^;{}]*\bsystemPrompt\s*:)/;

async function collectSourceFiles(dir, out = []) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			await collectSourceFiles(full, out);
		} else if (/\.(?:ts|mts|js|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

async function listAllExtensionEntryPaths() {
	const dirs = (await readdir(PACKAGES_ROOT, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && !isInternalPackage(join(PACKAGES_ROOT, entry.name)))
		.map((entry) => entry.name)
		.sort();
	const paths = [];
	for (const name of dirs) {
		if (name === "research-suite") continue;
		const pkg = JSON.parse(await readFile(join(PACKAGES_ROOT, name, "package.json"), "utf8"));
		for (const rel of pkg.pi?.extensions ?? []) {
			paths.push(resolve(PACKAGES_ROOT, name, rel));
		}
	}
	return paths;
}

function hashSections(sections) {
	const canonical = Object.keys(sections)
		.sort()
		.map((key) => `<${key}>\n${sections[key]}\n</${key}>`)
		.join("\n\n");
	return createHash("sha256").update(canonical).digest("hex");
}

function makeSyntheticFactories() {
	let turnIndex = 0;
	const harnessContractFactory = (pi) => {
		pi.on("before_agent_start", (event) => {
			event.systemPromptOptions.sections["drone-harness"] = "HARNESS_CONTRACT_V1";
		});
	};
	const dynamicRouteFactory = (pi) => {
		pi.on("before_agent_start", () => {
			turnIndex += 1;
			const route = turnIndex === 1 ? "literature" : "analysis";
			return {
				message: {
					customType: "pi-fastbrain-route",
					content: `Suggested research route: ${route}`,
					display: false,
				},
			};
		});
	};
	return { harnessContractFactory, dynamicRouteFactory };
}

function assertTurnsPreserveCache(order, turn1, turn2) {
	assert.equal(turn1.systemPromptOptions.forceSystemPrompt, undefined, `[${order}] Turn 1 forceSystemPrompt`);
	assert.equal(turn2.systemPromptOptions.forceSystemPrompt, undefined, `[${order}] Turn 2 forceSystemPrompt`);
	assert.equal(turn1.systemPromptOptions.sections["drone-harness"], "HARNESS_CONTRACT_V1");
	assert.ok(turn1.systemPromptOptions.sections["pi-lab-tools"], `[${order}] missing pi-lab-tools section`);
	assert.ok(turn1.systemPromptOptions.sections["pi-research"], `[${order}] missing pi-research section`);
	assert.equal(
		hashSections(turn1.systemPromptOptions.sections),
		hashSections(turn2.systemPromptOptions.sections),
		`[${order}] Turn 1 and Turn 2 system prompt section SHA-256 diverged`,
	);
	assert.deepEqual(turn1.systemPromptOptions.sections, turn2.systemPromptOptions.sections);
	assert.ok(
		turn1.messages.some(
			(m) =>
				m.customType === "pi-fastbrain-route" &&
				m.display === false &&
				String(m.content).includes("literature"),
		),
	);
	assert.ok(
		turn2.messages.some(
			(m) =>
				m.customType === "pi-fastbrain-route" &&
				m.display === false &&
				String(m.content).includes("analysis"),
		),
	);
}

async function verifyLoadOrder(allExtPaths, order, workDir, agentDir) {
	const extPaths = order === "forward" ? allExtPaths : [...allExtPaths].reverse();
	const { harnessContractFactory, dynamicRouteFactory } = makeSyntheticFactories();
	const settings = SettingsManager.inMemory({});
	const loader = new DefaultResourceLoader({
		cwd: workDir,
		agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		additionalExtensionPaths: extPaths,
		extensionFactories:
			order === "forward"
				? [harnessContractFactory, dynamicRouteFactory]
				: [dynamicRouteFactory, harnessContractFactory],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, [], `extension load errors in ${order} order`);
	const { session } = await createAgentSession({
		cwd: workDir,
		agentDir,
		resourceLoader: loader,
		settingsManager: settings,
		sessionManager: SessionManager.inMemory(),
	});
	try {
		const runner = session.extensionRunner;
		assert.ok(runner, "expected session.extensionRunner");
		const base = () => ({ cwd: workDir, selectedTools: ["read", "bash", "edit", "write"], sections: {} });
		const turn1 = await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Search literature on RNA-seq" },
			base(),
		);
		const turn2 = await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Run differential expression analysis" },
			base(),
		);
		assertTurnsPreserveCache(order, turn1, turn2);
	} finally {
		session.dispose();
	}
}

test("source code has zero legacy before_agent_start `return { systemPrompt }` overrides", async () => {
	const pkgDirs = (await readdir(PACKAGES_ROOT, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	const violations = [];
	for (const pkg of pkgDirs) {
		const files = await collectSourceFiles(join(PACKAGES_ROOT, pkg, "src"));
		for (const file of files) {
			const text = await readFile(file, "utf8");
			if (text.includes("before_agent_start") && LEGACY_SYSTEM_PROMPT_RETURN_RE.test(text)) {
				violations.push(file.slice(REPO_ROOT.length + 1));
			}
		}
	}
	assert.deepEqual(
		violations,
		[],
		`Legacy before_agent_start systemPrompt override found (breaks Pi 1.9 Prompt Cache): ${violations.join(", ")}`,
	);
});

test("all extensions preserve Prompt Cache prefix (forceSystemPrompt===undefined, Turn 1/2 SHA-256 identical) in any load order", async () => {
	const allExtPaths = await listAllExtensionEntryPaths();
	assert.ok(allExtPaths.length > 0, "expected built extension entry paths");
	const workDir = await mkdtemp(join(tmpdir(), "pi-prompt-cache-guard-"));
	const agentDir = join(workDir, "agent");
	try {
		for (const order of ["forward", "reversed"]) {
			await verifyLoadOrder(allExtPaths, order, workDir, agentDir);
		}
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});
