import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import piCore from "../src/index.ts";
import { listMemories } from "../src/lib.ts";
import { serializeMemory } from "../src/memory/entries.ts";
import { memoryDirs } from "../src/memory/locations.ts";
import { migrateLegacyMemory } from "../src/memory/migrate.ts";
import { memoryHost, tempDir } from "./memory-helpers.mjs";

const entry = (name, body, extra = {}) =>
	serializeMemory({ type: "feedback", name, description: name, body, ...extra });

async function legacyProject() {
	const projectPath = await tempDir("pi-core-legacy-");
	const legacy = join(projectPath, ".pi", "memory");
	await mkdir(legacy, { recursive: true });
	const files = {
		"feedback_style.md": entry("Style", "GB/T 7714", { author: "bot:main", claim: "fact" }),
		"feedback_tables.md": entry("Tables", "Prefer tables"),
		"user_role.md": serializeMemory({
			type: "user",
			name: "Role",
			description: "Role",
			body: "PI of the lab",
		}),
	};
	for (const [file, text] of Object.entries(files)) await writeFile(join(legacy, file), text);
	await writeFile(join(legacy, "MEMORY.md"), "# old index\n");
	return { projectPath, legacy, files, dir: memoryDirs({ layer: "project", projectPath }).dir };
}

const entryFiles = async (dir) =>
	(await readdir(dir)).filter((file) => file.endsWith(".md") && file !== "MEMORY.md").sort();

it("copies every entry byte for byte, keeps the old directory and writes the marker after checking", async () => {
	const p = await legacyProject();
	expect(migrateLegacyMemory(p.legacy, p.dir)).toBe("migrated");
	for (const [file, text] of Object.entries(p.files)) {
		expect(await readFile(join(p.dir, file), "utf8")).toBe(text);
		expect(await readFile(join(p.legacy, file), "utf8")).toBe(text);
	}
	const marker = JSON.parse(await readFile(join(p.dir, ".migrated.json"), "utf8"));
	expect(marker).toMatchObject({ v: 1, source: p.legacy, count: 3 });
	expect(
		listMemories({ layer: "project", projectPath: p.projectPath }).entries.find(
			(e) => e.file === "feedback_style.md",
		),
	).toMatchObject({
		author: "bot:main",
		claim: "fact",
	});
});

it("a name already taken by different content is copied under a new name, nothing is overwritten", async () => {
	const p = await legacyProject();
	await mkdir(p.dir, { recursive: true });
	const mine = entry("Style", "written after the upgrade", { author: "bot:other" });
	await writeFile(join(p.dir, "feedback_style.md"), mine);
	migrateLegacyMemory(p.legacy, p.dir);
	expect(await readFile(join(p.dir, "feedback_style.md"), "utf8")).toBe(mine);
	expect(await readFile(join(p.dir, "feedback_style-migrated.md"), "utf8")).toBe(
		p.files["feedback_style.md"],
	);
	expect(await entryFiles(p.dir)).toEqual([
		"feedback_style-migrated.md",
		"feedback_style.md",
		"feedback_tables.md",
		"user_role.md",
	]);
});

it("a run interrupted before the marker resumes without duplicating what it already copied", async () => {
	const p = await legacyProject();
	await mkdir(p.dir, { recursive: true });
	// The first run copied one entry and stopped before the rest and before the marker.
	await writeFile(join(p.dir, "feedback_style.md"), p.files["feedback_style.md"]);
	expect(migrateLegacyMemory(p.legacy, p.dir)).toBe("migrated");
	expect(await entryFiles(p.dir)).toEqual(["feedback_style.md", "feedback_tables.md", "user_role.md"]);
	const marker = JSON.parse(await readFile(join(p.dir, ".migrated.json"), "utf8"));
	expect(marker.files.map((record) => record.target).sort()).toEqual([
		"feedback_style.md",
		"feedback_tables.md",
		"user_role.md",
	]);
});

it("running again imports nothing twice, even after the user changed or removed copied entries", async () => {
	const p = await legacyProject();
	migrateLegacyMemory(p.legacy, p.dir);
	await writeFile(join(p.dir, "feedback_tables.md"), entry("Tables", "changed after the upgrade"));
	expect(migrateLegacyMemory(p.legacy, p.dir)).toBe("done");
	expect(migrateLegacyMemory(p.legacy, p.dir)).toBe("done");
	expect(await entryFiles(p.dir)).toEqual(["feedback_style.md", "feedback_tables.md", "user_role.md"]);
	expect(await readFile(join(p.dir, "feedback_tables.md"), "utf8")).toContain("changed after the upgrade");
});

it("nothing to copy writes no marker", async () => {
	const projectPath = await tempDir();
	const { dir, legacy } = memoryDirs({ layer: "project", projectPath });
	expect(migrateLegacyMemory(legacy, dir)).toBe("none");
});

it("the full entry copies the project and global 0.x directories at session start", async () => {
	const h = await memoryHost();
	const p = { legacy: join(h.project, ".pi", "memory") };
	await mkdir(p.legacy, { recursive: true });
	await writeFile(join(p.legacy, "feedback_a.md"), entry("A", "project"));
	const globalLegacy = join(h.agentDir, "memory", "global");
	await mkdir(globalLegacy, { recursive: true });
	await writeFile(join(globalLegacy, "user_b.md"), entry("B", "global"));
	piCore({
		...h.pi,
		registerCommand: () => undefined,
		getAllTools: () => [],
		getCommands: () => [],
		sendMessage: () => undefined,
		sendUserMessage: () => undefined,
	});
	for (const handler of h.handlers.get("session_start")) await handler({}, h.ctx);
	expect(listMemories({ layer: "project", projectPath: h.project }).entries.map((e) => e.file)).toEqual([
		"feedback_a.md",
	]);
	expect(listMemories({ layer: "global" }).entries.map((e) => e.file)).toEqual(["user_b.md"]);
});
