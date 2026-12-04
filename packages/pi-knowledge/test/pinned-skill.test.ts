import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	createEventBus,
	DefaultResourceLoader,
	parseFrontmatter,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_FIRST_GUIDANCE } from "../src/extension/knowledge-interface-shared.js";
import piKnowledge from "../src/index.js";
import piKnowledgeReadOnly from "../src/index.readonly.js";

const skillsDir = resolve(import.meta.dirname, "../skills");
const vaultDir = join(skillsDir, "research-vault");
/** Tools the skill may name that pi-research owns. */
const OTHER_PACKAGE_TOOLS = ["research_zotero_status", "research_zotero_save", "research_zotero_update"];
const TOOL_NAME = /\b(?:research|knowledge)_[a-z_]+\b/g;

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function vaultFiles() {
	const references = (await readdir(join(vaultDir, "references"))).map((name) =>
		join(vaultDir, "references", name),
	);
	return [join(vaultDir, "SKILL.md"), ...references];
}

/** Every tool name both entries register, through a plain recording stand-in for Pi. */
function registeredTools() {
	const names = new Set<string>();
	const pi = {
		events: createEventBus(),
		getSettings: () => ({}),
		on: () => undefined,
		registerTool: (tool: { name: string }) => names.add(tool.name),
		registerCommand: () => undefined,
		appendEntry: () => undefined,
		sendMessage: () => undefined,
		sendUserMessage: async () => undefined,
		getCommands: () => [],
	};
	piKnowledgeReadOnly(pi as never);
	piKnowledge(pi as never);
	return names;
}

describe("research-vault pinned skill", () => {
	it("is found by plain Pi's native skill discovery, without the references as skills", async () => {
		const work = await mkdtemp(join(tmpdir(), "pinned-skill-"));
		directories.push(work);
		const loader = new DefaultResourceLoader({
			cwd: work,
			agentDir: join(work, "agent"),
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			additionalSkillPaths: [skillsDir],
		});
		await loader.reload();
		const { skills, diagnostics } = loader.getSkills();
		expect(diagnostics).toEqual([]);
		expect(skills.map((skill) => skill.name).sort()).toEqual(["research-show-me", "research-vault"]);
	});

	it("declares the capability-layer metadata and keeps the pinned body under 2 KiB", async () => {
		const { frontmatter, body } = parseFrontmatter<{ metadata?: { pin?: unknown; domain?: unknown } }>(
			await readFile(join(vaultDir, "SKILL.md"), "utf8"),
		);
		expect(frontmatter.metadata).toEqual({ pin: true, domain: "knowledge-base" });
		expect("alwaysWith" in frontmatter).toBe(false);
		expect(Buffer.byteLength(body)).toBeLessThanOrEqual(2048);
	});

	it("links only to files that exist", async () => {
		for (const file of await vaultFiles()) {
			const text = await readFile(file, "utf8");
			for (const [, target] of text.matchAll(/\]\(([^)#\s]+)\)/g)) {
				if (/^[a-z]+:/.test(target)) continue;
				expect(existsSync(resolve(dirname(file), target)), `${file} → ${target}`).toBe(true);
			}
		}
	});

	it("names only tools that exist, in the skill and in the per-turn guidance", async () => {
		const known = new Set([...registeredTools(), ...OTHER_PACKAGE_TOOLS]);
		const texts = [
			LOCAL_FIRST_GUIDANCE,
			...(await Promise.all((await vaultFiles()).map((f) => readFile(f, "utf8")))),
		];
		const named = new Set(texts.flatMap((text) => text.match(TOOL_NAME) ?? []));
		expect([...named].filter((name) => !known.has(name))).toEqual([]);
		expect(LOCAL_FIRST_GUIDANCE).not.toMatch(/\bweb_search\b/);
	});
});
