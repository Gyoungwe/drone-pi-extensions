import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	GROOM_ACTIONS,
	groomApply,
	groomPreview,
	JOURNAL_RECONCILED_TOPIC,
	journalProjectId,
	listMemories,
	readJobJournal,
	reconcileOfflineJobs,
	saveMemoryAsUser,
} from "../src/lib.js";
import { registerMemoryMaintenance } from "../src/memory/maintenance.js";
import { openMemoryLayer } from "../src/memory/store.js";
import { memoryHost, tempDir } from "./memory-helpers.mjs";

const project = (h) => ({ layer: "project", projectPath: h.project });
const bot = "bot:analysis";

function seedBotEntries(h) {
	const store = openMemoryLayer(project(h));
	store.save(bot, { type: "project", name: "Aligner", body: "Use STAR 2.7 for mouse liver." });
	store.save("session:main", {
		type: "project",
		name: "aligner.",
		body: "Use STAR 2.7.11 for mouse liver, two-pass.",
	});
	store.save(bot, {
		type: "project",
		name: "Trimming mouse liver",
		body: "Mouse liver RNA-seq trimming uses fastp with adapter auto detection and quality 20",
	});
	store.save(bot, {
		type: "project",
		name: "Trim settings",
		body: "Mouse liver RNA-seq trimming uses fastp with adapter auto detection and quality 20\nKeep reads >= 36 bp",
	});
	store.save(bot, {
		type: "reference",
		name: "Index paths",
		body: `${"Index at /data/idx\n".repeat(4)}\n\n\n\nGTF at /data/gtf   \n${"Index at /data/idx\n".repeat(3)}`,
	});
	return store;
}

const snapshot = (h) => JSON.stringify(listMemories(project(h)).entries.map((e) => [e.file, e.hash]));

it("Track 4: /memory-groom closed-set preview: produces supersede/merge/compress with baselines and diffs, and never writes", async () => {
	const h = await memoryHost();
	seedBotEntries(h);
	const before = snapshot(h);
	const historyBefore = readFileSync(join(openMemoryLayer(project(h)).dir, ".history.jsonl"), "utf8");
	const { suggestions } = groomPreview(project(h));
	expect(snapshot(h)).toBe(before);
	expect(readFileSync(join(openMemoryLayer(project(h)).dir, ".history.jsonl"), "utf8")).toBe(historyBefore);
	expect(suggestions.map((s) => s.action).sort()).toEqual(["compress", "merge", "supersede"]);
	for (const s of suggestions) {
		expect(GROOM_ACTIONS).toContain(s.action);
		expect(s.id).toMatch(/^groom_[0-9a-f]{16}$/);
		expect(s.baselineHash).toMatch(/^[0-9a-f]{64}$/);
		expect(s.baselines.map((b) => b.file)).toEqual(s.affectedFiles);
		expect(s.userProtected).toBe(false);
	}
	const sup = suggestions.find((s) => s.action === "supersede");
	expect(sup.result).toBeNull();
	expect(sup.affectedFiles).toEqual(["project_aligner-2.md", "project_aligner.md"]);
	expect(sup.removes).toEqual(["project_aligner.md"]);
	expect(sup.diff.find((d) => d.file === "project_aligner.md").after).toBeNull();
	const merge = suggestions.find((s) => s.action === "merge");
	expect(merge.result.body).toContain("Keep reads >= 36 bp");
	expect(merge.diff.find((d) => d.file === merge.result.file).after).toContain("edited: user");
	const comp = suggestions.find((s) => s.action === "compress");
	expect(comp.result.body.match(/Index at/g)).toHaveLength(1);
	expect(comp.result.body).toContain("GTF at /data/gtf");
	// Deterministic: same input → same ids/hashes.
	expect(groomPreview(project(h)).suggestions).toEqual(suggestions);
});

it("Track 4: /memory-groom closed-set preview: applies one item by id+baselineHash, rejects drift and stale ids, and is undoable", async () => {
	const h = await memoryHost();
	const store = seedBotEntries(h);
	const { suggestions } = groomPreview(project(h));
	const merge = suggestions.find((s) => s.action === "merge");
	const comp = suggestions.find((s) => s.action === "compress");
	expect(() => groomApply(project(h), { id: merge.id, baselineHash: "0".repeat(64) })).toThrow(
		expect.objectContaining({ code: "BASELINE_HASH_MISMATCH" }),
	);
	expect(() => groomApply(project(h), { id: "groom_bogus", baselineHash: merge.baselineHash })).toThrow(
		expect.objectContaining({ code: "GROOM_INVALID" }),
	);
	// Concurrent drift on an affected file after the preview.
	store.save(bot, {
		file: comp.affectedFiles[0],
		type: "reference",
		name: "Index paths",
		body: "changed elsewhere",
	});
	expect(() => groomApply(project(h), comp)).toThrow(
		expect.objectContaining({ code: "BASELINE_HASH_MISMATCH" }),
	);
	const result = groomApply(project(h), { id: merge.id, baselineHash: merge.baselineHash });
	expect(result).toMatchObject({ v: 1, applied: true, action: "merge" });
	expect(result.revisionIds).toHaveLength(2);
	const files = listMemories(project(h)).entries.map((e) => e.file);
	expect(files).toContain(merge.result.file);
	expect(files).not.toContain(merge.removes[0]);
	for (const id of result.revisionIds.slice().reverse()) store.undo("user", id);
	expect(listMemories(project(h)).entries.map((e) => e.file)).toContain(merge.removes[0]);
});

it("Track 4: /memory-groom closed-set preview: never rewrites locked / hand-edited entries (USER_PROTECTED) and never writes them", async () => {
	const h = await memoryHost();
	saveMemoryAsUser(project(h), {
		type: "user",
		name: "Style",
		body: `${"Okabe-Ito palette\n".repeat(6)}`,
		locked: true,
	});
	const store = openMemoryLayer(project(h));
	const hand = store.save(bot, { type: "feedback", name: "Hand", body: `${"same line\n".repeat(6)}` });
	const handPath = join(store.dir, hand.file);
	writeFileSync(handPath, `${readFileSync(handPath, "utf8")}\nsame line\n`);
	const before = snapshot(h);
	const { suggestions } = groomPreview(project(h));
	expect(suggestions).toHaveLength(2);
	for (const s of suggestions) {
		expect(s.userProtected).toBe(true);
		expect(() => groomApply(project(h), { id: s.id, baselineHash: s.baselineHash })).toThrow(
			expect.objectContaining({ code: "USER_PROTECTED" }),
		);
	}
	expect(snapshot(h)).toBe(before);
});

it("Track 4: /memory-groom closed-set preview: /memory-groom previews without writing; apply needs explicit user args", async () => {
	const h = await memoryHost();
	seedBotEntries(h);
	const commands = new Map();
	h.pi.registerCommand = (name, def) => commands.set(name, def);
	registerMemoryMaintenance(h.pi, { idleMs: 5 });
	const notes = [];
	const ctx = { ...h.ctx, mode: "interactive", ui: { notify: (m) => notes.push(m) } };
	const previews = [];
	h.events.on("pi-core:memory.groom.preview", (p) => previews.push(p));
	const before = snapshot(h);
	await commands.get("memory-groom").handler("", ctx);
	expect(snapshot(h)).toBe(before);
	expect(notes[0]).toContain("nothing was changed");
	expect(previews[0].previews[0].suggestions.length).toBe(3);
	const s = previews[0].previews[0].suggestions[0];
	await commands.get("memory-groom").handler(`apply project ${s.id} ${s.baselineHash}`, ctx);
	expect(notes.at(-1)).toMatch(/^Applied/);
	expect(snapshot(h)).not.toBe(before);
	await commands.get("memory-groom").handler(`apply project ${s.id} ${s.baselineHash}`, ctx);
	expect(notes.at(-1)).toContain("BASELINE_HASH_MISMATCH");
});

it("Track 4: /memory-groom closed-set preview: idle gate nudges once after agent_end and is cancelled by a new turn", async () => {
	const h = await memoryHost();
	seedBotEntries(h);
	h.pi.registerCommand = () => undefined;
	registerMemoryMaintenance(h.pi, { idleMs: 20 });
	const nudges = [];
	h.events.on("pi-core:memory.groom.suggested", (p) => nudges.push(p));
	const fire = async (name) => {
		for (const handler of h.handlers.get(name) ?? []) await handler({ type: name }, h.ctx);
	};
	await fire("agent_end");
	await fire("agent_start");
	await new Promise((r) => setTimeout(r, 60));
	expect(nudges).toHaveLength(0);
	await fire("agent_end");
	await new Promise((r) => setTimeout(r, 60));
	await fire("agent_end");
	await new Promise((r) => setTimeout(r, 60));
	expect(nudges).toHaveLength(1);
	expect(nudges[0].applicable).toBe(3);
});

function writeTask(agentDir, taskId, meta) {
	const dir = join(agentDir, "pi-lab-tools", "tasks", taskId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "meta.json"),
		JSON.stringify({ v: 1, taskId, title: taskId, command: "x", startedAt: "2026-12-14T00:00:00Z", ...meta }),
	);
}

it("Track 3: session_start offline job booking: books finished local + known-session remote jobs once, outside the project tree", async () => {
	const h = await memoryHost();
	const done = "2026-12-15T06:00:00Z";
	writeTask(h.agentDir, "local-1", {
		host: "local",
		cwd: join(h.project, "sub"),
		status: "completed",
		finishedAt: done,
		exitCode: 0,
	});
	writeTask(h.agentDir, "slurm-30h", {
		host: "hpc",
		cwd: "/scratch/u/run",
		sessionId: "sess-A",
		status: "failed",
		finishedAt: done,
		exitCode: 137,
		title: "align token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
	});
	writeTask(h.agentDir, "running-1", { host: "local", cwd: h.project, status: "running" });
	writeTask(h.agentDir, "elsewhere", {
		host: "local",
		cwd: "/tmp/other-project",
		status: "completed",
		finishedAt: done,
	});
	writeTask(h.agentDir, "foreign-remote", {
		host: "hpc",
		cwd: "/x",
		sessionId: "sess-Z",
		status: "completed",
		finishedAt: done,
	});
	// Session A ran in this project before (it started the Slurm job).
	reconcileOfflineJobs({ projectPath: h.project, agentDir: h.agentDir, sessionId: "sess-A" });
	const rows = readJobJournal(h.project, h.agentDir);
	expect(rows.map((r) => r.taskId).sort()).toEqual(["local-1", "slurm-30h"]);
	const slurm = rows.find((r) => r.taskId === "slurm-30h");
	expect(slurm).toMatchObject({ host: "hpc", status: "failed", exitCode: 137 });
	expect(slurm.title).not.toContain("ghp_");
	expect(JSON.stringify(rows)).not.toContain("/scratch/u/run");
	const again = reconcileOfflineJobs({ projectPath: h.project, agentDir: h.agentDir, sessionId: "sess-B" });
	expect(again.added).toHaveLength(0);
	expect(readJobJournal(h.project, h.agentDir)).toHaveLength(2);
	expect(again.journalDir).toBe(join(h.agentDir, "pi-core", "journal", journalProjectId(h.project)));
	expect(existsSync(join(h.project, ".pi"))).toBe(false);
});

it("Track 3: session_start offline job booking: session_start hook emits the reconciled event; symlinked journal dirs are refused without writing", async () => {
	const h = await memoryHost();
	writeTask(h.agentDir, "local-2", {
		host: "local",
		cwd: h.project,
		status: "completed",
		finishedAt: "2026-12-15T01:00:00Z",
	});
	h.pi.registerCommand = () => undefined;
	registerMemoryMaintenance(h.pi);
	const events = [];
	h.events.on(JOURNAL_RECONCILED_TOPIC, (p) => events.push(p));
	await h.start();
	expect(events[0].added.map((r) => r.taskId)).toEqual(["local-2"]);

	const h2 = await memoryHost();
	const outside = await tempDir("pi-core-outside-");
	mkdirSync(join(h2.agentDir, "pi-core"), { recursive: true });
	symlinkSync(outside, join(h2.agentDir, "pi-core", "journal"));
	writeTask(h2.agentDir, "local-3", {
		host: "local",
		cwd: h2.project,
		status: "completed",
		finishedAt: "2026-12-15T01:00:00Z",
	});
	expect(() => reconcileOfflineJobs({ projectPath: h2.project, agentDir: h2.agentDir })).toThrow(
		/symlinked journal/,
	);
	expect(existsSync(join(outside, journalProjectId(h2.project)))).toBe(false);
});

it("P1-3: /memory-groom merges overlapping Chinese and mixed CJK+English memories without short-note or batch false-merge explosions", async () => {
	const h = await memoryHost();
	const store = openMemoryLayer(project(h));
	store.save(bot, {
		type: "project",
		name: "小鼠肝脏质控参数",
		body: "小鼠肝脏转录组测序数据使用fastp自动去接头并按质量值20过滤低质量读段",
	});
	store.save(bot, {
		type: "project",
		name: "小鼠肝脏质控补充",
		body: "小鼠肝脏转录组测序数据使用fastp自动去接头并按质量值20过滤低质量读段\n保留长度大于36bp的有效读段",
	});
	// Single-CJK-char boundary around ASCII identifiers must not glue ASCII tokens
	store.save(bot, {
		type: "feedback",
		name: "差异分析工具",
		body: "用DESeq2做差异表达分析并用ggrepel标注显著基因",
	});
	store.save(bot, {
		type: "feedback",
		name: "差异分析习惯",
		body: "使用DESeq2进行差异表达分析并用ggrepel标注显著基因",
	});
	// Very short 1-2 char Chinese notes must not trigger false merges
	store.save(bot, { type: "user", name: "图", body: "高清" });
	store.save(bot, { type: "user", name: "表", body: "高清" });

	const { suggestions } = groomPreview(project(h));
	const merges = suggestions.filter((s) => s.action === "merge");
	expect(merges.some((m) => m.result.body.includes("保留长度大于36bp的有效读段"))).toBe(true);
	expect(merges.some((m) => m.result.body.includes("DESeq2"))).toBe(true);
	expect(merges.some((m) => m.type === "user")).toBe(false);
	const zhMerge = merges.find((m) => m.result.body.includes("保留长度大于36bp的有效读段"));
	const applied = groomApply(project(h), { id: zhMerge.id, baselineHash: zhMerge.baselineHash });
	expect(applied.applied).toBe(true);

	// Unrelated large batch should neither false-merge nor degrade performance
	const hBatch = await memoryHost();
	const batchStore = openMemoryLayer(project(hBatch));
	const topics = [
		"基因组组装",
		"蛋白质谱",
		"单细胞聚类",
		"甲基化测序",
		"冷冻电镜",
		"代谢通路",
		"荧光成像",
		"流式分选",
		"晶体衍射",
		"空间转录",
	];
	const organs = ["海马体", "心肌细胞", "骨髓造血", "视网膜", "胰岛贝塔", "肾小管"];
	for (let i = 0; i < 60; i += 1) {
		const t = topics[i % topics.length];
		const o = organs[Math.floor(i / topics.length)];
		batchStore.save(bot, {
			type: "project",
			name: `${o}${t}记录${i}`,
			body: `${o}组织${t}流程编号R${i}工具T${i * 7 + 3}参数P${i * 11 + 5}指标M${i * 13 + 9}`,
		});
	}
	const t0 = performance.now();
	const batchPreview = groomPreview(project(hBatch));
	expect(performance.now() - t0).toBeLessThan(1_000);
	expect(batchPreview.suggestions.filter((s) => s.action === "merge")).toHaveLength(0);
});
