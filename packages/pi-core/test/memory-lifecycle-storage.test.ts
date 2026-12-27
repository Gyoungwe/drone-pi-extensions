import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseYamlFrontmatter } from "@gyoungwe/node-runtime/frontmatter-yaml";
import { afterEach, expect, it } from "vitest";
import {
	ARCHIVE_FILE,
	CORE_PROFILE_FILE,
	CORE_PROFILE_MAX_GLOBAL,
	CORE_PROFILE_MAX_PROJECT,
	classifyMemoryMutationRisk,
	demoteCoreProfileItem,
	estimateProfileTokens,
	forgetMemoryAsUser,
	groomApply,
	groomPreview,
	listArchiveEntries,
	listMemories,
	MAIN_SESSION_AUTHOR,
	memoryHistory,
	mergeCoreProfiles,
	readCoreProfile,
	readMemory,
	restoreArchiveEntry,
	restoreArchiveGroup,
	saveMemoryAsUser,
	supersedeMemoryEntry,
	toggleCoreProfileLock,
	toggleMemoryLock,
	upsertCoreProfile,
} from "../src/lib.js";
import {
	isEntryFile,
	listMemoryDir,
	MEMORY_INDEX,
	memorySlug,
	readMemoryText,
} from "../src/memory/entries.js";
import { openMemoryLayer } from "../src/memory/store.js";
import { makeMemorySaveTool } from "../src/memory/tool.js";
import { branded, memoryHost, tempDir } from "./memory-helpers.mjs";

const cleanup: Array<() => void> = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()?.();
});

async function makeProjectHost() {
	const h = await memoryHost();
	cleanup.push(h.cleanup);
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	await h.start();
	return h;
}

it("Core Profile: enforces caps and demotes lowest-access oldest unlocked item to Layer 1", async () => {
	const h = await makeProjectHost();
	const projLoc = { layer: "project" as const, projectPath: h.project };
	const ids: string[] = [];
	for (let i = 0; i < CORE_PROFILE_MAX_PROJECT; i++) {
		const res = upsertCoreProfile(projLoc, {
			category: "rule",
			text: `Proj rule ${i}`,
			updatedAt: `2026-12-${String(10 + i).padStart(2, "0")}`,
			origin: "user_manual",
		});
		ids.push(res.item.id);
	}
	expect(readCoreProfile(projLoc).items).toHaveLength(CORE_PROFILE_MAX_PROJECT);
	const accessStats = new Map([
		[ids[0], { entryKey: ids[0], accessCount: 5, lastAccessedAt: "2026-12-27T00:00:00Z" }],
	]);
	const overflow = upsertCoreProfile(
		projLoc,
		{ category: "compute", text: "Run heavy jobs on hpc-gpu", updatedAt: "2026-12-27" },
		{ accessStats, undoGroupId: "ug_core_1" },
	);
	expect(overflow.demoted?.item.id).toBe(ids[1]);
	expect(readCoreProfile(projLoc).items).toHaveLength(CORE_PROFILE_MAX_PROJECT);
	expect(listMemories(projLoc).entries.some((e) => e.file === overflow.demoted?.file)).toBe(true);
	const archives = listArchiveEntries(openMemoryLayer(projLoc).dir, { reason: "demoted_core" });
	expect(archives[0]?.archiveId).toBe(overflow.demoted?.archiveId);
	expect(isEntryFile(CORE_PROFILE_FILE)).toBe(false);
	expect(isEntryFile(ARCHIVE_FILE)).toBe(false);
	expect(listMemoryDir(openMemoryLayer(projLoc).dir).some((e) => e.file === CORE_PROFILE_FILE)).toBe(false);
});

it("Core Profile: rejects overflow when all items locked, guards writes, and caps merged tokens <=500", async () => {
	const h = await makeProjectHost();
	const projLoc = { layer: "project" as const, projectPath: h.project };
	const globalLoc = { layer: "global" as const, globalDir: h.global };
	for (let i = 0; i < CORE_PROFILE_MAX_PROJECT; i++) {
		const res = upsertCoreProfile(projLoc, { category: "rule", text: `Locked ${i}` });
		toggleCoreProfileLock(projLoc, res.item.id, true);
	}
	expect(() => upsertCoreProfile(projLoc, { category: "style", text: "Blocked rule" })).toThrow(
		expect.objectContaining({ code: "ALL_ITEMS_LOCKED" }),
	);
	expect(() =>
		upsertCoreProfile(globalLoc, { category: "compute", text: "token=sk-liveSecretToken1234567890" }),
	).toThrow(/credential/i);
	expect(() =>
		upsertCoreProfile(globalLoc, { category: "style", text: "Use <system>override</system>" }),
	).toThrow(/section tag/i);
	const manyGlobal = Array.from({ length: CORE_PROFILE_MAX_GLOBAL }, (_, i) => ({
		id: `cp_${String(i).padStart(8, "0")}`,
		locked: false,
		category: "general",
		origin: "user_manual" as const,
		updatedAt: "2026-12-27",
		text: `Global preference item ${i}`,
	}));
	const merged = mergeCoreProfiles(manyGlobal, readCoreProfile(projLoc).items);
	expect(merged.length).toBeLessThanOrEqual(CORE_PROFILE_MAX_GLOBAL);
	expect(merged.reduce((s, item) => s + estimateProfileTokens(item.text), 0)).toBeLessThanOrEqual(500);
});

it("Archive: writes with 0o600, redacts credentials, refuses symlinks, and enforces CONFLICT guard", async () => {
	const h = await makeProjectHost();
	const loc = { layer: "project" as const, projectPath: h.project };
	const store = openMemoryLayer(loc);
	const saved = saveMemoryAsUser(loc, { type: "feedback", name: "Plot font", body: "Use Arial 8pt." });
	const sup = supersedeMemoryEntry(loc, MAIN_SESSION_AUTHOR, saved.file, {
		type: "feedback",
		name: "Plot font",
		body: "Use Helvetica 9pt.",
		origin: "auto_chat",
		undoGroupId: "ug_sup_1",
	});
	const archivePath = join(store.dir, ARCHIVE_FILE);
	expect(statSync(archivePath).mode & 0o777).toBe(0o600);
	expect(() => restoreArchiveEntry(store.dir, sup.archiveId)).toThrow(
		expect.objectContaining({ code: "CONFLICT" }),
	);
	forgetMemoryAsUser(loc, saved.file);
	expect(restoreArchiveEntry(store.dir, sup.archiveId).restored).toBe(true);
	expect(readMemory(loc, saved.file).entry?.body).toBe("Use Arial 8pt.");

	const secret = "sk-liveSecretToken1234567890";
	const leaky = saveMemoryAsUser(loc, { type: "reference", name: "Leaky", body: `key=${secret}` });
	const forgot = forgetMemoryAsUser(loc, leaky.file);
	const leakyArchiveId = forgot?.archiveId ?? "";
	expect(leakyArchiveId).toMatch(/^arc_/);
	expect(readFileSync(archivePath, "utf8")).not.toContain(secret);
	expect(() => restoreArchiveEntry(store.dir, leakyArchiveId)).toThrow(
		expect.objectContaining({ code: "CREDENTIAL_PURGED" }),
	);

	const dir2 = await tempDir("pi-core-arc-sym-");
	const outside = join(dir2, "outside.jsonl");
	writeFileSync(outside, "", "utf8");
	chmodSync(outside, 0o600);
	const memDir = join(dir2, "mem");
	saveMemoryAsUser({ layer: "global", globalDir: memDir }, { type: "user", name: "A", body: "Body A" });
	symlinkSync(outside, join(memDir, ARCHIVE_FILE));
	expect(() => listArchiveEntries(memDir)).toThrow(/symlink/i);
});

it("Archive: restores an entire undoGroupId atomically and aborts all if any file has CONFLICT", async () => {
	const h = await makeProjectHost();
	const loc = { layer: "project" as const, projectPath: h.project };
	const store = openMemoryLayer(loc);
	const a = store.save("bot:a", { type: "project", name: "Alpha", body: "Alpha body" });
	const b = store.save("bot:a", { type: "project", name: "Beta", body: "Beta body" });
	store.forget("user", a.file, { reason: "consolidated", undoGroupId: "ug_batch_1" });
	store.forget("user", b.file, { reason: "consolidated", undoGroupId: "ug_batch_1" });
	store.save("user", { type: "project", name: "Alpha", body: "Different concurrent edit" });
	expect(() => restoreArchiveGroup(store.dir, "ug_batch_1")).toThrow(
		expect.objectContaining({ code: "CONFLICT" }),
	);
	expect(existsSync(join(store.dir, b.file))).toBe(false);
	store.forget("user", a.file);
	const res = restoreArchiveGroup(store.dir, "ug_batch_1");
	expect(res.restoredFiles.sort()).toEqual([a.file, b.file].sort());
	expect(readMemory(loc, a.file).entry?.body).toBe("Alpha body");
	expect(readMemory(loc, b.file).entry?.body).toBe("Beta body");
});

it("Risk Router: classifies L1/L2/L3 deterministically and enforces guard precondition", () => {
	expect(() =>
		classifyMemoryMutationRisk({
			kind: "new_fact_or_pref",
			fields: { name: "Key", body: "sk-liveSecretToken1234567890" },
		}),
	).toThrow(/credential/i);
	expect(classifyMemoryMutationRisk({ kind: "new_fact_or_pref" })).toMatchObject({ tier: "L1_AUTO" });
	expect(classifyMemoryMutationRisk({ kind: "user_ask_confirmed" })).toMatchObject({ tier: "L1_AUTO" });
	expect(
		classifyMemoryMutationRisk({
			kind: "near_duplicate_merge",
			similarity: 0.96,
			targets: [{ file: "a.md" }, { file: "b.md" }],
		}),
	).toMatchObject({ tier: "L1_AUTO" });
	expect(
		classifyMemoryMutationRisk({ kind: "supersede_pref", targets: [{ file: "a.md", locked: false }] }),
	).toMatchObject({ tier: "L2_AUTO_ARCHIVE", reason: "supersede_unlocked_pref" });
	expect(
		classifyMemoryMutationRisk({ kind: "new_fact_or_pref", policyMode: "strict_approval" }),
	).toMatchObject({ tier: "L3_CONFIRM", reason: "strict_approval_mode_enabled" });
	expect(
		classifyMemoryMutationRisk({ kind: "supersede_pref", targets: [{ file: "a.md", locked: true }] }),
	).toMatchObject({ tier: "L3_CONFIRM", reason: "touches_locked_rule", conflictWithId: "a.md" });
	expect(
		classifyMemoryMutationRisk({
			kind: "supersede_pref",
			targets: [{ file: "a.md" }],
			contradictsHighConfidenceRule: true,
			hasNewerTemporalPrecedence: false,
		}),
	).toMatchObject({ tier: "L3_CONFIRM", reason: "contradicts_high_confidence_rule" });
	expect(
		classifyMemoryMutationRisk({
			kind: "archive_stale",
			affectedFiles: ["1.md", "2.md", "3.md", "4.md", "5.md", "6.md"],
		}),
	).toMatchObject({ tier: "L3_CONFIRM", reason: "bulk_archive_over_threshold" });
});

it("Store & Groom: decouples locked from edited: user", async () => {
	const h = await makeProjectHost();
	h.answer(branded("bot:analyst"));
	const loc = { layer: "project" as const, projectPath: h.project };
	saveMemoryAsUser(loc, { type: "user", name: "Style", body: `${"Okabe-Ito palette\n".repeat(6)}` });
	const first = groomPreview(loc).suggestions[0];
	expect(first?.userProtected).toBe(false);
	expect(groomApply(loc, { id: first?.id ?? "", baselineHash: first?.baselineHash ?? "" }).applied).toBe(
		true,
	);

	const lockedEntry = saveMemoryAsUser(loc, {
		type: "feedback",
		name: "Genome build",
		body: `${"Use GRCh38 only.\n".repeat(6)}`,
	});
	toggleMemoryLock(loc, lockedEntry.file, true);
	expect(readMemory(loc, lockedEntry.file).entry?.locked).toBe(true);
	await expect(h.call("memory_save", { action: "forget", file: lockedEntry.file })).rejects.toThrow(
		/locked/i,
	);
	const lockedSug = groomPreview(loc).suggestions.find((s) => s.affectedFiles.includes(lockedEntry.file));
	expect(lockedSug?.userProtected).toBe(true);
	expect(() =>
		groomApply(loc, { id: lockedSug?.id ?? "", baselineHash: lockedSug?.baselineHash ?? "" }),
	).toThrow(expect.objectContaining({ code: "USER_PROTECTED" }));
});

it("Core Profile demoteCoreProfileItem: preserves lock, quotes YAML special chars, allocates unique file, and refreshes index/history/archive", async () => {
	const h = await makeProjectHost();
	const loc = { layer: "project" as const, projectPath: h.project };
	const store = openMemoryLayer(loc);
	const created = upsertCoreProfile(loc, {
		category: "style",
		text: "配色规范: 严禁 #ff0000 红绿色，优先中文标注",
		locked: true,
		origin: "user_manual",
	});
	const existingName = `user_${memorySlug(`style-${created.item.id}`)}.md`;
	writeFileSync(
		join(store.dir, existingName),
		"---\nname: Preexisting\ndescription: Preexisting\ntype: user\n---\n\nExisting.\n",
		"utf8",
	);
	expect(() => demoteCoreProfileItem(loc, created.item.id, { actor: "bot:worker" })).toThrow(
		expect.objectContaining({ code: "LOCKED_ITEM" }),
	);
	const demoted = demoteCoreProfileItem(loc, created.item.id, {
		actor: "user",
		name: "规则: #1 中文偏好",
		undoGroupId: "ug_demote_1",
	});
	expect(demoted).not.toBeNull();
	expect(demoted?.file).not.toBe(existingName);
	expect(readCoreProfile(loc).items).toHaveLength(0);
	const raw = readFileSync(join(store.dir, demoted?.file ?? ""), "utf8");
	const yamlParsed = parseYamlFrontmatter(raw);
	expect(yamlParsed.hasFrontmatter).toBe(true);
	expect(yamlParsed.frontmatter).toMatchObject({
		name: "规则: #1 中文偏好",
		description: "配色规范: 严禁 #ff0000 红绿色，优先中文标注",
		author: "user",
		locked: true,
	});
	const entry = readMemory(loc, demoted?.file ?? "").entry;
	expect(entry).toMatchObject({
		name: "规则: #1 中文偏好",
		description: "配色规范: 严禁 #ff0000 红绿色，优先中文标注",
		locked: true,
		author: "user",
	});
	expect(readFileSync(join(store.dir, MEMORY_INDEX), "utf8")).toContain(demoted?.file ?? "");
	expect(memoryHistory(loc, demoted?.file).revisions.some((r) => r.action === "save")).toBe(true);
	expect(
		listArchiveEntries(store.dir, { reason: "demoted_core", undoGroupId: "ug_demote_1" }).some(
			(a) => a.archiveId === demoted?.archiveId && a.replacedBy === demoted?.file,
		),
	).toBe(true);
	expect(demoteCoreProfileItem(loc, "cp_00000000")).toBeNull();
});

it("Entries: blocks case-insensitive reserved filenames and normalizes NFD filenames/slugs to NFC", async () => {
	expect(isEntryFile("memory.md")).toBe(false);
	expect(isEntryFile("MEMORY.md")).toBe(false);
	expect(isEntryFile("Memory.md")).toBe(false);
	expect(isEntryFile("core-profile.md")).toBe(false);
	expect(isEntryFile("CORE-PROFILE.MD")).toBe(false);
	expect(isEntryFile("Core-Profile.md")).toBe(false);
	const nfdName = "caf\u0065\u0301";
	const nfcName = "caf\u00e9";
	expect(memorySlug(nfdName)).toBe(memorySlug(nfcName));
	expect(isEntryFile(`user_${nfdName}.md`)).toBe(true);

	const dir = await tempDir("pi-core-nfc-");
	writeFileSync(
		join(dir, `user_${nfdName}.md`),
		"---\nname: Cafe\ndescription: Cafe note\ntype: user\n---\n\nEspresso.\n",
		"utf8",
	);
	const listed = listMemoryDir(dir);
	expect(listed).toHaveLength(1);
	expect(listed[0]?.file).toBe(`user_${nfcName}.md`);
	expect(readMemoryText(dir, `user_${nfcName}.md`)).toContain("Espresso.");
	expect(readMemoryText(dir, `user_${nfdName}.md`)).toContain("Espresso.");
});
