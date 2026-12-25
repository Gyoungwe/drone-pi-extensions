import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
	defaultAccessStatsDbPath,
	getAccessStatsMap,
	memoryAccessEntryKey,
	recordAccessHits,
} from "./access-stats.js";
import {
	CHRONOLOGY_EXTRACTION_RULES,
	guardCompletedAt,
	isExpiredMemory,
	mergeChronology,
} from "./chronology.js";
import { parseMemory, serializeMemory } from "./entries.js";
import {
	createExtractionState,
	saveMemoryDataBeforeIndex,
	shouldRetryExtraction,
	transitionExtractionState,
} from "./extraction-state.js";
import { importObservations } from "./import.js";
import { memoryBulkPrompt } from "./prompt.js";
import {
	comparePrimaryCandidate,
	cosineSimilarity,
	runSleepHygiene,
	shouldRunSleepHygiene,
} from "./sleep-hygiene.js";
import { openMemoryLayer, USER_AUTHOR } from "./store.js";

const tempDirs: string[] = [];

function makeTempProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-core-m2-"));
	tempDirs.push(dir);
	return dir;
}

function make384Vec(baseSeed: number, delta = 0): Float32Array {
	const vec = new Float32Array(384);
	for (let i = 0; i < 384; i += 1) {
		vec[i] = Math.sin(baseSeed * (i + 1)) + (i === 0 ? delta : 0);
	}
	return vec;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

test("chronology: preserves 2024 sentAt with timezone across import, recall, and L1 fold", async () => {
	const projectPath = makeTempProject();
	const location = { layer: "project" as const, projectPath };
	const oldSentAt = "2024-05-12T09:30:00+08:00";
	const todaySavedAt = "2026-12-25T14:00:00+08:00";

	const imported = importObservations(location, "legacy-notes.sqlite", [
		{
			id: 1,
			title: "RNA-seq pipeline preference",
			body: "Always run STAR 2.7.11a with GRCh38.",
			kind: "project",
			sent_at: oldSentAt,
			saved_at: todaySavedAt,
		},
	]);
	expect(imported.inserted).toBe(1);

	const store = openMemoryLayer(location);
	expect(store.list()[0]?.sentAt).toBe(oldSentAt);
	expect(store.list()[0]?.savedAt).toBe(todaySavedAt);

	const prompt = memoryBulkPrompt(projectPath, null, null);
	expect(prompt).toContain(`sentAt: ${oldSentAt}`);
	expect(prompt).not.toContain(`sentAt: ${todaySavedAt}`);

	store.save(USER_AUTHOR, {
		type: "reference",
		name: "RNA-seq pipeline preference",
		description: "project",
		body: "Always run STAR 2.7.11a with GRCh38.",
		sentAt: "2026-12-25T15:00:00+08:00",
		savedAt: todaySavedAt,
	});
	const report = await runSleepHygiene({ location, now: new Date("2026-12-26T03:00:00+08:00"), force: true });
	expect(report.layer1.exactDuplicatesFolded).toBe(1);
	expect(report.layer1.foldedGroups[0]?.preservedSentAt).toBe(oldSentAt);
	expect(store.list().length).toBe(1);
	expect(store.list()[0]?.sentAt).toBe(oldSentAt);
});

test("chronology: enforces Promise != Completion and round-trips frontmatter", () => {
	const projectPath = makeTempProject();
	const store = openMemoryLayer({ layer: "project", projectPath });

	expect(CHRONOLOGY_EXTRACTION_RULES).toContain("承诺 ≠ 完成");
	expect(guardCompletedAt("2026-12-25", "计划下周完成差异表达分析")).toBeUndefined();
	expect(guardCompletedAt("2026-12-25", "I promise to run DESeq2 tomorrow")).toBeUndefined();
	expect(guardCompletedAt("2026-12-25", "已完成差异表达分析并提交结果")).toBe("2026-12-25");

	const planned = store.save(USER_AUTHOR, {
		type: "project",
		name: "DESeq2 plan",
		body: "计划明天运行 DESeq2 分析",
		sentAt: "2024-08-01T10:00:00+08:00",
		eventOrDueDate: "2024-08-05",
		completedAt: "2026-12-25",
	});
	expect(store.read(planned.file)?.completedAt).toBeUndefined();
	expect(store.read(planned.file)?.sentAt).toBe("2024-08-01T10:00:00+08:00");

	const parsed = parseMemory(
		serializeMemory({
			type: "project",
			name: "Done task",
			description: "Done task",
			body: "Finished QC run.",
			sentAt: "2024-03-10T08:00:00+08:00",
			completedAt: "2024-03-11",
			savedAt: "2026-12-25T10:00:00Z",
		}),
	);
	expect(parsed?.sentAt).toBe("2024-03-10T08:00:00+08:00");
	expect(parsed?.completedAt).toBe("2024-03-11");

	const merged = mergeChronology(
		{ sentAt: "2024-01-02T03:04:05+08:00", savedAt: "2024-01-02T03:05:00+08:00" },
		{ sentAt: "2026-12-25T09:00:00+08:00", savedAt: "2026-12-25T09:01:00+08:00" },
	);
	expect(merged.sentAt).toBe("2024-01-02T03:04:05+08:00");
});

test("PM-474: allows retry ONLY for skipped-unavailable and blocks downgrading extracted", () => {
	const skipped = createExtractionState("skipped-unavailable", { reason: "model-offline" });
	const nothing = createExtractionState("nothing-to-keep", { reason: "chitchat" });
	const extracted = transitionExtractionState(skipped, "extracted");

	expect(shouldRetryExtraction(skipped)).toBe(true);
	expect(shouldRetryExtraction("skipped-unavailable")).toBe(true);
	expect(shouldRetryExtraction(nothing)).toBe(false);
	expect(shouldRetryExtraction(extracted)).toBe(false);
	expect(extracted.attempts).toBe(2);
	expect(() => transitionExtractionState(extracted, "nothing-to-keep")).toThrow(/terminal/i);
});

test("PM-474: persists Markdown even when embedding indexer fails", async () => {
	const projectPath = makeTempProject();
	const store = openMemoryLayer({ layer: "project", projectPath });
	const result = await saveMemoryDataBeforeIndex(
		() =>
			store.save(USER_AUTHOR, {
				type: "feedback",
				name: "Prefer concise tables",
				body: "Always summarize DEG results in a compact markdown table.",
				sentAt: "2025-06-01T12:00:00+08:00",
			}),
		async () => {
			throw new Error("local ONNX embedding worker unavailable");
		},
	);
	expect(result.indexed).toBe(false);
	expect(result.extractionStatus).toBe("skipped-unavailable");
	expect(shouldRetryExtraction(result.extractionStatus)).toBe(true);
	expect(result.indexError).toContain("unavailable");
	expect(store.read(result.change.file)?.body).toContain("compact markdown table");
});

test("access-stats: batch-updates access_count and last_accessed_at in one SQLite transaction", () => {
	const projectPath = makeTempProject();
	const dbPath = defaultAccessStatsDbPath(join(projectPath, ".pi", "pi-core", "memory"));
	const k1 = memoryAccessEntryKey("project", "project_a.md");
	const k2 = memoryAccessEntryKey("project", "project_b.md");

	expect(
		recordAccessHits(dbPath, [
			{ entryKey: k1, namespace: "project", accessedAt: "2026-12-25T01:00:00Z" },
			{ entryKey: k2, namespace: "project", accessedAt: "2026-12-25T01:00:00Z" },
			{ entryKey: k1, namespace: "project", accessedAt: "2026-12-25T02:00:00Z" },
		]),
	).toEqual({ ok: true, updated: 2 });
	expect(
		recordAccessHits(dbPath, [{ entryKey: k1, namespace: "project", accessedAt: "2026-12-25T03:00:00Z" }]).ok,
	).toBe(true);

	const stats = getAccessStatsMap(dbPath, [k1, k2, "project:missing.md"]);
	expect(stats.get(k1)?.accessCount).toBe(3);
	expect(stats.get(k1)?.lastAccessedAt).toBe("2026-12-25T03:00:00Z");
	expect(stats.get(k2)?.accessCount).toBe(1);
	expect(stats.has("project:missing.md")).toBe(false);
});

test("sleep-hygiene: archives expired temp memories, clusters L2 >=0.95 non-destructively, L3 off by default", async () => {
	const projectPath = makeTempProject();
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);

	const expired = store.save(USER_AUTHOR, {
		type: "project",
		name: "Temp scratch reminder",
		body: "Check temporary queue before Friday.",
		expiresAt: "2026-12-20T00:00:00Z",
	});
	expect(isExpiredMemory({ expiresAt: "2026-12-20T00:00:00Z" }, Date.parse("2026-12-25T03:00:00Z"))).toBe(
		true,
	);
	expect(isExpiredMemory(undefined, Date.parse("2026-12-25T03:00:00Z"))).toBe(false);

	const lowFreq = store.save(USER_AUTHOR, {
		type: "project",
		name: "IH involution note A",
		body: "Infantile hemangioma involution relies on endothelial apoptosis.",
		sentAt: "2024-04-01T10:00:00+08:00",
		savedAt: "2026-12-25T01:00:00+08:00",
	});
	const highFreq = store.save(USER_AUTHOR, {
		type: "project",
		name: "IH involution note B",
		body: "Hemangioma involution pathways involve endothelial apoptosis and stem cell differentiation.",
		sentAt: "2025-07-01T10:00:00+08:00",
		savedAt: "2026-12-25T02:00:00+08:00",
	});
	recordAccessHits(defaultAccessStatsDbPath(store.dir), [
		{ entryKey: memoryAccessEntryKey("project", highFreq.file), namespace: "project" },
		{ entryKey: memoryAccessEntryKey("project", highFreq.file), namespace: "project" },
		{ entryKey: memoryAccessEntryKey("project", lowFreq.file), namespace: "project" },
	]);
	expect(
		comparePrimaryCandidate(
			{ file: "g.md", layer: "global", accessCount: 0, updatedAtEpoch: 1 },
			{ file: "p.md", layer: "project", accessCount: 99, updatedAtEpoch: 9999 },
		),
	).toBeLessThan(0);

	const beforeA = readFileSync(join(store.dir, lowFreq.file), "utf8");
	const beforeB = readFileSync(join(store.dir, highFreq.file), "utf8");
	const v1 = make384Vec(1.5, 0);
	const v2 = make384Vec(1.5, 0.01);
	expect(cosineSimilarity(v1, v2)).toBeGreaterThanOrEqual(0.95);
	expect(Number.isNaN(cosineSimilarity(new Float32Array([1, Number.NaN]), new Float32Array([1, 2])))).toBe(
		true,
	);

	const embedTexts = vi.fn(async (texts: readonly string[]) => ({
		vectors: texts.map((_, idx) => (idx === 0 ? v1 : v2)),
		fingerprint: "local:multilingual-e5-small:384",
		dimension: 384,
	}));
	const report = await runSleepHygiene({ location, now: new Date("2026-12-25T03:00:00+08:00"), embedTexts });
	expect(report.layer1.expiredArchived).toEqual([expired.file]);
	expect(report.layer2.proposals.length).toBe(1);
	expect(report.layer2.proposals[0].primaryFile).toBe(highFreq.file);
	expect(report.layer2.proposals[0].preservedSentAt).toBe("2024-04-01T10:00:00+08:00");
	expect(report.layer3.enabled).toBe(false);
	expect(readFileSync(join(store.dir, lowFreq.file), "utf8")).toBe(beforeA);
	expect(readFileSync(join(store.dir, highFreq.file), "utf8")).toBe(beforeB);

	const sameDay = await runSleepHygiene({ location, now: new Date("2026-12-25T15:00:00+08:00"), embedTexts });
	expect(sameDay.ran).toBe(false);
	expect(sameDay.scheduleReason).toBe("already-ran-today");
	expect(shouldRunSleepHygiene(report.state, new Date("2026-12-27T01:00:00+08:00")).reason).toBe(
		"catch-up-overdue",
	);
});

test("review regressions: prospective promises, legacy permanent merge, bot overwrite, schedule & L2/L3/DB faults", async () => {
	// Prospective/negated promises containing completion words must NOT set completedAt.
	for (const text of [
		"I will get it finished by Friday",
		"We plan to get this done next week",
		"TODO: get PR merged",
		"Scheduled to be published next month",
		"计划明天把报告完成了",
		"I haven't finished the QC run",
		"The manuscript is not published yet",
	]) {
		expect(guardCompletedAt("2026-12-25", text)).toBeUndefined();
	}
	expect(guardCompletedAt("2026-12-25", "Completed migration; this will reduce latency.")).toBe("2026-12-25");
	// Merging a temporary entry into a legacy permanent entry ({}) must stay permanent.
	expect(mergeChronology({}, { expiresAt: "2026-12-20T00:00:00Z" }).expiresAt).toBeUndefined();

	// Same-actor overwrite without `input.file` must preserve existing original sentAt.
	const projectPath = makeTempProject();
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);
	const first = store.save("bot:researcher", {
		type: "project",
		name: "Pipeline config",
		body: "Initial STAR config",
		sentAt: "2024-01-15T08:00:00+08:00",
	});
	const second = store.save("bot:researcher", {
		type: "project",
		name: "Pipeline config",
		body: "Updated STAR config",
		sentAt: "2026-12-25T10:00:00+08:00",
		savedAt: "2026-12-25T10:00:00+08:00",
	});
	expect(second.file).toBe(first.file);
	expect(store.read(first.file)?.sentAt).toBe("2024-01-15T08:00:00+08:00");

	// Pre-window run (01:00 local) must schedule tomorrow 03:00, not trigger at 00:05 next day.
	const earlyRun = await runSleepHygiene({ location, now: new Date(2026, 11, 25, 1, 0, 0), force: true });
	expect(earlyRun.state.nextScheduledAt).toBe(new Date(2026, 11, 26, 3, 0, 0).toISOString());
	expect(shouldRunSleepHygiene(earlyRun.state, new Date(2026, 11, 26, 0, 5, 0))).toEqual({
		due: false,
		reason: "not-due",
	});

	// Layer 2 invalid/NaN batch -> skipped-unavailable; L3 rejects non-gray/self pairs & isolates errors.
	store.save(USER_AUTHOR, { type: "project", name: "Second entry", body: "Different note body." });
	const badEmbed = await runSleepHygiene({
		location,
		now: new Date(2026, 11, 27, 3, 0, 0),
		force: true,
		embedTexts: async (texts) => ({
			vectors: texts.map(() => new Float32Array([1, Number.NaN])),
			fingerprint: "test:2",
			dimension: 2,
		}),
	});
	expect(badEmbed.layer2.status).toBe("skipped-unavailable");

	const g1 = new Float32Array([1, 0, 0]);
	const g2 = new Float32Array([0.9, Math.sqrt(1 - 0.81), 0]);
	const l3Checked = await runSleepHygiene({
		location,
		now: new Date(2026, 11, 28, 3, 0, 0),
		force: true,
		embedTexts: async () => ({ vectors: [g1, g2], fingerprint: "test:3", dimension: 3 }),
		enableL3GrayZone: true,
		reviewGrayZone: async () => [{ primaryFile: first.file, secondaryFile: first.file, reason: "self" }],
	});
	expect(l3Checked.layer3.proposals).toEqual([]);

	// Corrupt SQLite DB degrades gracefully without throwing or leaking handles.
	const corruptDb = join(projectPath, "corrupt.sqlite");
	writeFileSync(corruptDb, "not a sqlite database");
	expect(recordAccessHits(corruptDb, [{ entryKey: "project:a.md", namespace: "project" }]).ok).toBe(false);
	expect(getAccessStatsMap(corruptDb, ["project:a.md"]).size).toBe(0);
});
