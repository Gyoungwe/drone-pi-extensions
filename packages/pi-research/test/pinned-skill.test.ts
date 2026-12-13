import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DefaultResourceLoader, parseFrontmatter, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { fakePi } from "./fake-pi.js";

const skillsDir = resolve(import.meta.dirname, "../skills");
const workflowDir = join(skillsDir, "research-workflow");
/** Tools the skill may name that other suite packages own (pi-knowledge, pi-core). */
const OTHER_PACKAGE_TOOLS = [
	"knowledge_search",
	"knowledge_read",
	"research_search_knowledge",
	"research_read_knowledge",
	"research_check_answer",
	"memory_save",
];
const TOOL_NAME = /\b(?:research|knowledge|memory|connector)_[a-z_]+\b/g;

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function work() {
	const directory = await mkdtemp(join(tmpdir(), "pinned-skill-"));
	directories.push(directory);
	return directory;
}

async function workflowFiles() {
	const references = (await readdir(join(workflowDir, "references"))).map((name) =>
		join(workflowDir, "references", name),
	);
	return [join(workflowDir, "SKILL.md"), ...references];
}

describe("research-workflow pinned skill", () => {
	it("is found by plain Pi's native skill discovery, without the references as skills", async () => {
		const cwd = await work();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: join(cwd, "agent"),
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			additionalSkillPaths: [skillsDir],
		});
		await loader.reload();
		const { skills, diagnostics } = loader.getSkills();
		expect(diagnostics).toEqual([]);
		expect(skills.map((skill) => skill.name)).toEqual(["research-workflow"]);
	});

	it("declares the capability-layer metadata and keeps the pinned body under 1.5 KiB", async () => {
		const { frontmatter, body } = parseFrontmatter<{ metadata?: { pin?: unknown; domain?: unknown } }>(
			await readFile(join(workflowDir, "SKILL.md"), "utf8"),
		);
		expect(frontmatter.metadata).toEqual({ pin: true, domain: "research-planning" });
		expect("alwaysWith" in frontmatter).toBe(false);
		expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1536);
	});

	it("links only to files that exist", async () => {
		for (const file of await workflowFiles()) {
			const text = await readFile(file, "utf8");
			for (const [, target] of text.matchAll(/\]\(([^)#\s]+)\)/g)) {
				if (/^[a-z]+:/.test(target)) continue;
				expect(existsSync(resolve(dirname(file), target)), `${file} → ${target}`).toBe(true);
			}
		}
	});

	it("names only tools that exist", async () => {
		const pi = fakePi({ cwd: await work() });
		const known = new Set([...pi.tools.keys(), ...OTHER_PACKAGE_TOOLS]);
		const texts = await Promise.all((await workflowFiles()).map((file) => readFile(file, "utf8")));
		const named = new Set(texts.flatMap((text) => text.match(TOOL_NAME) ?? []));
		expect([...named].filter((name) => !known.has(name))).toEqual([]);
	});
});
