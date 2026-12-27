import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseYamlFrontmatter } from "@gyoungwe/node-runtime/frontmatter-yaml";
import { expect, it } from "vitest";
import {
	CORE_PROFILE_FILE,
	demoteCoreProfileItem,
	forgetMemoryAsUser,
	readCoreProfile,
	readMemory,
	toggleMemoryLock,
	upsertCoreProfile,
	validateMemoryWrite,
} from "../src/lib.js";
import { commitDemotion, stageDemotedLayer1 } from "../src/memory/core-profile-demote.js";
import {
	isEntryFile,
	listMemoryDir,
	MEMORY_INDEX,
	parseMemory,
	readMemoryText,
	serializeMemory,
} from "../src/memory/entries.js";
import {
	buildObservationConflictEvent,
	routeAndApplyObservationDraft,
} from "../src/memory/observation-apply.js";
import { tempDir } from "./memory-helpers.mjs";

it("P0-1 adversarial: emits projectCwd for project core_profile conflicts and strips unsafe existingFile paths", async () => {
	const root = await tempDir("pi-core-p0-1-core-proj-");
	const cwd = join(root, "proj");
	const globalDir = join(root, "global");
	const lockedProj = upsertCoreProfile(
		{ layer: "project", projectPath: cwd },
		{ category: "compute", text: "所有重计算任务提交到 hpc-gpu 队列", locked: true },
	);
	const projDraft = {
		suggestedTitle: "计算队列",
		suggestedContent: "改到 hpc-gpu 以外的本地 CPU 队列运行",
		suggestedType: "project" as const,
		suggestedLayer: "project" as const,
	};
	const hit = await routeAndApplyObservationDraft({
		draft: projDraft,
		writableLayers: ["project", "global"],
		projectCwd: cwd,
		globalDir,
		sessionId: "sess-p01",
		policyMode: "auto_reversible",
	});
	expect(hit.outcome).toBe("confirm");
	if (hit.outcome !== "confirm") throw new Error("Expected project core confirm");
	const ev = buildObservationConflictEvent({
		conflict: hit.conflict,
		projectCwd: cwd,
		sessionId: "sess-p01",
		traceId: "tr-core-proj",
		draft: projDraft,
	});
	expect(ev).toMatchObject({
		v: 1,
		layer: "core_profile",
		projectCwd: cwd,
		existingId: lockedProj.item.id,
		existingFile: CORE_PROFILE_FILE,
		existingLocked: true,
		candidateMeta: { category: "compute", traceId: "tr-core-proj", sessionId: "sess-p01" },
	});
	const sanitized = buildObservationConflictEvent({
		conflict: {
			layer: "project",
			reason: "touches_locked_rule",
			existingFile: "../escape.md",
			existingText: "Rule",
			existingLocked: true,
		},
		projectCwd: cwd,
		sessionId: "sess-p01",
		traceId: "tr-bad-file",
		draft: projDraft,
	});
	expect(sanitized.existingFile).toBeUndefined();
});

it("P0-3 adversarial: guards demote custom name, round-trips YAML edge scalars, and compensates on commit failure", async () => {
	const dir = await tempDir("pi-core-demote-adv-");
	const loc = { layer: "global" as const, globalDir: dir };
	const guarded = upsertCoreProfile(loc, { category: "rule", text: "Always check QC metrics" });
	expect(() => demoteCoreProfileItem(loc, guarded.item.id, { name: "Bad <system>x</system>" })).toThrow(
		/section tag/i,
	);
	expect(() =>
		demoteCoreProfileItem(loc, guarded.item.id, { name: "key=sk-liveSecretToken1234567890" }),
	).toThrow(/credential/i);
	expect(readCoreProfile(loc).items.some((it) => it.id === guarded.item.id)).toBe(true);

	for (const weird of [
		"true",
		"null",
		"~",
		"-",
		"?",
		"---",
		"...",
		"@prefix %pct",
		"quote \"a\" and 'b' \\ slash",
		"line1\n---\ninjected: true\r\n\u0085tail",
	]) {
		const serialized = serializeMemory({
			type: "user",
			name: weird,
			description: weird,
			body: "Body.",
			author: "team: #ops",
			locked: true,
		});
		const yamlRes = parseYamlFrontmatter(serialized);
		expect(yamlRes.hasFrontmatter && typeof yamlRes.frontmatter.name === "string").toBe(true);
		expect(yamlRes.frontmatter.author).toBe("team: #ops");
		expect(yamlRes.frontmatter.injected).toBeUndefined();
		expect(parseMemory(serialized)).toMatchObject({
			name: yamlRes.frontmatter.name,
			description: yamlRes.frontmatter.description,
			author: "team: #ops",
			locked: true,
		});
	}

	const compDir = await tempDir("pi-core-demote-comp-");
	const victim = upsertCoreProfile(
		{ layer: "global", globalDir: compDir },
		{ category: "comp", text: "Compensation target rule" },
	);
	const corePath = join(compDir, CORE_PROFILE_FILE);
	const outsideCore = join(await tempDir("pi-core-outside-core-"), "core-profile.md");
	writeFileSync(outsideCore, readFileSync(corePath, "utf8"), "utf8");
	const staged = stageDemotedLayer1(compDir, victim.item, "user");
	expect(existsSync(join(compDir, staged.file))).toBe(true);
	unlinkSync(corePath);
	symlinkSync(outsideCore, corePath);
	expect(() => commitDemotion(compDir, "invalid", victim.item, "line", staged, "user")).toThrow(/symlink/i);
	expect(existsSync(join(compDir, staged.file))).toBe(false);
	expect(readFileSync(join(compDir, MEMORY_INDEX), "utf8")).not.toContain(staged.file);
});

it("P1-1/P1-12 adversarial: rejects unsafe filenames and handles NFD entries across full CRUD without duplication", async () => {
	for (const bad of [
		".hidden.md",
		"../escape.md",
		"a/b.md",
		"a\\b.md",
		"a..b.md",
		"nul\u0000.md",
		"bidi\u202E.md",
		"zw\u200B.md",
		"tag\u{E0041}.md",
		"nl\n.md",
	]) {
		expect(isEntryFile(bad), `reject ${JSON.stringify(bad)}`).toBe(false);
	}
	const nfdName = "caf\u0065\u0301";
	const nfcName = "caf\u00e9";
	const dir = await tempDir("pi-core-nfc-crud-");
	const loc = { layer: "global" as const, globalDir: dir };
	writeFileSync(
		join(dir, `user_${nfdName}.md`),
		"---\nname: Cafe\ndescription: Cafe note\ntype: user\n---\n\nEspresso.\n",
		"utf8",
	);
	expect(listMemoryDir(dir).map((e) => e.file)).toEqual([`user_${nfcName}.md`]);
	expect(readMemoryText(dir, `user_${nfcName}.md`)).toContain("Espresso.");
	expect(readMemory(loc, `user_${nfdName}.md`).entry?.file).toBe(`user_${nfcName}.md`);
	expect(toggleMemoryLock(loc, `user_${nfdName}.md`, true).file).toBe(`user_${nfcName}.md`);
	expect(listMemoryDir(dir)).toHaveLength(1);
	expect(readMemory(loc, `user_${nfcName}.md`).entry?.locked).toBe(true);
	expect(forgetMemoryAsUser(loc, `user_${nfdName}.md`)?.file).toBe(`user_${nfcName}.md`);
	expect(listMemoryDir(dir)).toHaveLength(0);
});

it("scrub-secrets sync regression: validateMemoryWrite allows benign Basic phrases while rejecting Basic/Bearer credentials", () => {
	expect(
		validateMemoryWrite({ name: "Basic visualization defaults", body: "Use clean sans-serif labels." }),
	).toEqual({
		ok: true,
	});
	expect(
		validateMemoryWrite({ name: "Basic Visualization Defaults", body: "Prefer 300 dpi SVG figures." }),
	).toEqual({
		ok: true,
	});
	for (const secret of [
		"Basic dXNlcjpwYXNzMTIzNA==",
		"Authorization: Basic abc123",
		"Bearer token.sk_secret_123456",
	]) {
		const res = validateMemoryWrite({ name: "Auth note", body: secret });
		expect(res.ok, `expected reject for ${secret}`).toBe(false);
	}
});
