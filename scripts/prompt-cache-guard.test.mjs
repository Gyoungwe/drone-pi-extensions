import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

// Catches both `return { systemPrompt: ... }` and ES6 shorthand `return { systemPrompt }`,
// as well as arrow implicit returns `=> ({ systemPrompt })` / `=> ({ systemPrompt: ... })`.
const LEGACY_SYSTEM_PROMPT_RETURN_RE =
	/(?:return\s*\{[^;{}]*\bsystemPrompt\b(?:\s*:|\s*[,}])|=>\s*\(\s*\{[^;{}]*\bsystemPrompt\b(?:\s*:|\s*[,}]))/;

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

function sha256(text) {
	return createHash("sha256").update(text).digest("hex");
}

function makeSyntheticFactories() {
	let turnIndex = 0;
	const renderedPrompts = [];
	const harnessContractFactory = {
		name: "drone-harness-contract",
		factory: (pi) => {
			pi.on("before_agent_start", (event) => {
				event.systemPromptOptions.sections["drone-harness"] = "HARNESS_CONTRACT_V1";
			});
		},
	};
	const dynamicRouteFactory = {
		name: "pi-fastbrain-dynamic-route",
		factory: (pi) => {
			pi.on("before_agent_start", (event) => {
				if (event.messageType === "custom") return;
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
		},
	};
	const renderedPromptProbeFactory = {
		name: "prompt-cache-probe",
		factory: (pi) => {
			pi.on("before_agent_start", (event) => {
				// Accesses Pi 1.9's live buildSystemPrompt(currentOptions) getter after all extensions ran.
				renderedPrompts.push(event.systemPrompt);
			});
		},
	};
	return { harnessContractFactory, dynamicRouteFactory, renderedPromptProbeFactory, renderedPrompts };
}

async function seedWorkspaceContext(workDir) {
	const piDir = join(workDir, ".pi");
	const memDir = join(piDir, "pi-core", "memory");
	await mkdir(memDir, { recursive: true });
	await writeFile(
		join(piDir, "project-space.json"),
		JSON.stringify({
			v: 1,
			goal: "Verify Pi 1.9 Prompt Cache prefix stability",
			items: [{ id: "cache-1", title: "Audit sections", status: "in_progress", updatedAt: 1 }],
		}),
	);
	await writeFile(
		join(memDir, "feedback_cache.md"),
		"---\nname: Cache Rule\ndescription: Keep prompt prefix stable\ntype: feedback\n---\nAlways preserve Prompt Cache.\n",
	);
}

function assertLabToolsSection(order, label, turn, expectLabTools) {
	if (expectLabTools) {
		assert.ok(
			turn.systemPromptOptions.sections["pi-lab-tools"],
			`[${order}] ${label} expected pi-lab-tools section for compute session`,
		);
		return;
	}
	assert.equal(
		turn.systemPromptOptions.sections["pi-lab-tools"],
		undefined,
		`[${order}] ${label} expected pi-lab-tools omitted for pure literature/Q&A session`,
	);
}

function assertTurnsPreserveCache(order, turns, renderedPrompts, expectLabTools) {
	const [turn1, turn2, turnCustom] = turns;
	for (const [label, turn] of [
		["Turn 1", turn1],
		["Turn 2", turn2],
		["Custom turn", turnCustom],
	]) {
		assert.equal(
			turn.systemPromptOptions.forceSystemPrompt,
			undefined,
			`[${order}] ${label} forceSystemPrompt`,
		);
		assert.equal(turn.systemPromptOptions.sections["drone-harness"], "HARNESS_CONTRACT_V1");
		assert.ok(turn.systemPromptOptions.sections["pi-core"], `[${order}] missing pi-core section`);
		assert.ok(
			turn.systemPromptOptions.sections["drone-project-space"],
			`[${order}] missing drone-project-space section`,
		);
		assertLabToolsSection(order, label, turn, expectLabTools);
		assert.ok(turn.systemPromptOptions.sections["pi-research"], `[${order}] missing pi-research section`);
	}
	assert.deepEqual(turn1.systemPromptOptions.sections, turn2.systemPromptOptions.sections);
	assert.deepEqual(turn1.systemPromptOptions.sections, turnCustom.systemPromptOptions.sections);
	assert.equal(renderedPrompts.length, 3, `[${order}] expected 3 rendered prompts`);
	const [p1, p2, pCustom] = renderedPrompts;
	assert.ok(p1.includes("HARNESS_CONTRACT_V1"), `[${order}] rendered prompt missing harness contract`);
	assert.ok(
		p1.includes("Always preserve Prompt Cache."),
		`[${order}] rendered prompt missing pi-core memory`,
	);
	assert.ok(
		p1.includes("Verify Pi 1.9 Prompt Cache prefix stability"),
		`[${order}] rendered prompt missing drone-project-space`,
	);
	assert.equal(sha256(p1), sha256(p2), `[${order}] Turn 1 and Turn 2 rendered systemPrompt SHA-256 diverged`);
	assert.equal(
		sha256(p1),
		sha256(pCustom),
		`[${order}] Turn 1 and custom triggerTurn rendered systemPrompt SHA-256 diverged`,
	);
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

async function verifyLoadOrder(allExtPaths, order, workDir, agentDir, options) {
	const extPaths = order === "harness-first" ? allExtPaths : [...allExtPaths].reverse();
	const { harnessContractFactory, dynamicRouteFactory, renderedPromptProbeFactory, renderedPrompts } =
		makeSyntheticFactories();
	const settings = SettingsManager.inMemory({
		"pi-core": { globalMemoryDir: join(agentDir, "pi-core", "memory") },
	});
	settings.setProjectTrusted(true);
	const loader = new DefaultResourceLoader({
		cwd: workDir,
		agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		additionalExtensionPaths: extPaths,
		extensionFactories: [harnessContractFactory, dynamicRouteFactory, renderedPromptProbeFactory],
		extensionsOverride: (result) => {
			const harness = result.extensions.find((ext) => ext.path === "<inline:drone-harness-contract>");
			const route = result.extensions.find((ext) => ext.path === "<inline:pi-fastbrain-dynamic-route>");
			const probe = result.extensions.find((ext) => ext.path === "<inline:prompt-cache-probe>");
			const diskExts = result.extensions.filter((ext) => ext !== harness && ext !== route && ext !== probe);
			const ordered =
				order === "harness-first"
					? [harness, ...diskExts, route, probe]
					: [...diskExts, harness, route, probe];
			return { ...result, extensions: ordered.filter(Boolean) };
		},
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
		const turn1 = await runner.emitBeforeAgentStart({ messageType: "user", prompt: options.prompt1 }, base());
		const turn2 = await runner.emitBeforeAgentStart({ messageType: "user", prompt: options.prompt2 }, base());
		const turnCustom = await runner.emitBeforeAgentStart(
			{
				messageType: "custom",
				message: { role: "custom", customType: "wake", content: "continue", display: false, timestamp: 1 },
			},
			base(),
		);
		assertTurnsPreserveCache(order, [turn1, turn2, turnCustom], renderedPrompts, options.expectLabTools);
	} finally {
		session.dispose();
	}
}

test("static guard regex catches both keyed and ES6 shorthand systemPrompt returns", () => {
	assert.equal(LEGACY_SYSTEM_PROMPT_RETURN_RE.test("return { systemPrompt: base + 'x' };"), true);
	assert.equal(LEGACY_SYSTEM_PROMPT_RETURN_RE.test("return { systemPrompt };"), true);
	assert.equal(LEGACY_SYSTEM_PROMPT_RETURN_RE.test("return { systemPrompt, message };"), true);
	assert.equal(LEGACY_SYSTEM_PROMPT_RETURN_RE.test("() => ({ systemPrompt })"), true);
	assert.equal(LEGACY_SYSTEM_PROMPT_RETURN_RE.test("() => ({ systemPrompt: 'x' })"), true);
	assert.equal(
		LEGACY_SYSTEM_PROMPT_RETURN_RE.test("event.systemPromptOptions.sections['pi-core'] = x;"),
		false,
	);
});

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

test("all extensions preserve Prompt Cache prefix (forceSystemPrompt===undefined, real rendered SHA-256 identical) in harness-first and harness-last load orders", async () => {
	const allExtPaths = await listAllExtensionEntryPaths();
	assert.ok(allExtPaths.length > 0, "expected built extension entry paths");
	const workDir = await mkdtemp(join(tmpdir(), "pi-prompt-cache-guard-"));
	const agentDir = join(workDir, "agent");
	try {
		await seedWorkspaceContext(workDir);
		for (const order of ["harness-first", "harness-last"]) {
			await verifyLoadOrder(allExtPaths, order, workDir, agentDir, {
				expectLabTools: false,
				prompt1: "Search literature on RNA-seq",
				prompt2: "Run differential expression analysis",
			});
			await verifyLoadOrder(allExtPaths, order, workDir, agentDir, {
				expectLabTools: true,
				prompt1: "Run analysis script train.py over ssh",
				prompt2: "Summarize those findings",
			});
		}
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});
