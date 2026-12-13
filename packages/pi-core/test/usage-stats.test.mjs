import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import piCore from "../dist/index.mjs";
import {
	extractSkillNameFromPath,
	readUsageStats,
	recordUsageStat,
	sanitizeUsageKey,
	USAGE_STATS_VERSION,
	usageStatsPath,
} from "../dist/lib.mjs";

const env = { root: "" };

beforeEach(() => {
	env.root = mkdtempSync(join(tmpdir(), "pi-core-usage-stats-"));
});

afterEach(() => {
	rmSync(env.root, { recursive: true, force: true });
});

it("records skills, tools, and ui counts atomically with 0o600 permissions and zero sensitive payloads", () => {
	const statsFile = usageStatsPath(env.root);
	const t1 = new Date("2026-12-13T10:00:00.000Z");
	const t2 = new Date("2026-12-13T10:05:00.000Z");

	recordUsageStat("tools", "knowledge_search", { filePath: statsFile, now: t1 });
	recordUsageStat("tools", "knowledge_search", { filePath: statsFile, now: t2 });
	recordUsageStat("skills", "research-vault", { filePath: statsFile, now: t1 });
	recordUsageStat("ui", "settings.extensions", { filePath: statsFile, now: t2 });

	const snap = readUsageStats(statsFile);
	expect(snap).toEqual({
		version: USAGE_STATS_VERSION,
		skills: { "research-vault": { count: 1, lastUsedAt: t1.toISOString() } },
		tools: { knowledge_search: { count: 2, lastUsedAt: t2.toISOString() } },
		ui: { "settings.extensions": { count: 1, lastUsedAt: t2.toISOString() } },
	});

	const mode = statSync(statsFile).mode & 0o777;
	expect(mode).toBe(0o600);

	const raw = readFileSync(statsFile, "utf8");
	expect(raw).not.toContain(env.root);
});

it("rejects symlinked file and symlinked parent directory on read and write", () => {
	const realDir = join(env.root, "real");
	mkdirSync(realDir, { recursive: true });
	const decoyFile = join(realDir, "decoy.json");
	writeFileSync(decoyFile, '{"version":1,"skills":{},"tools":{},"ui":{}}');

	const droneDir = join(env.root, "drone");
	mkdirSync(droneDir, { recursive: true });
	const linkFile = join(droneDir, "usage-stats.json");
	symlinkSync(decoyFile, linkFile);

	expect(() => readUsageStats(linkFile)).toThrow(/symlink/i);
	expect(() => recordUsageStat("tools", "bash", { filePath: linkFile })).toThrow(/symlink/i);

	const linkDir = join(env.root, "link-drone");
	symlinkSync(realDir, linkDir);
	const insideLinkDir = join(linkDir, "usage-stats.json");
	expect(() => readUsageStats(insideLinkDir)).toThrow(/symlink/i);
	expect(() => recordUsageStat("tools", "bash", { filePath: insideLinkDir })).toThrow(/symlink/i);
});

it("rejects path-like or prompt-like keys and extracts only skill slugs from SKILL.md paths", () => {
	expect(sanitizeUsageKey("/Users/secret/file.md")).toBeUndefined();
	expect(sanitizeUsageKey("../escape")).toBeUndefined();
	expect(sanitizeUsageKey("prompt with spaces")).toBeUndefined();
	expect(() => recordUsageStat("tools", "/etc/passwd", { filePath: usageStatsPath(env.root) })).toThrow(
		/Invalid usage stat key/i,
	);

	expect(extractSkillNameFromPath("/Users/me/.agents/skills/research-vault/SKILL.md")).toBe("research-vault");
	expect(extractSkillNameFromPath("C:\\repo\\skills\\nature-figure\\SKILL.md")).toBe("nature-figure");
	expect(extractSkillNameFromPath("/Users/me/private/notes.md")).toBeUndefined();
});

it("prunes oldest entries when exceeding maxEntries cap", () => {
	const statsFile = usageStatsPath(env.root);
	for (let i = 0; i < 6; i += 1) {
		recordUsageStat("tools", `tool_${i}`, {
			filePath: statsFile,
			now: new Date(Date.UTC(2026, 11, 13, 10, i, 0)),
			maxEntries: 3,
		});
	}
	const snap = readUsageStats(statsFile, 3);
	expect(Object.keys(snap.tools).sort()).toEqual(["tool_3", "tool_4", "tool_5"]);
});

it("preserves all increments under concurrent writes", async () => {
	const statsFile = usageStatsPath(env.root);
	await Promise.all(
		Array.from({ length: 12 }, (_, idx) =>
			Promise.resolve().then(() =>
				recordUsageStat("tools", idx % 2 === 0 ? "subagent" : "knowledge_search", { filePath: statsFile }),
			),
		),
	);
	const snap = readUsageStats(statsFile);
	expect(snap.tools.subagent?.count).toBe(6);
	expect(snap.tools.knowledge_search?.count).toBe(6);
});

it("observes tool_call passively via piCore without blocking and records SKILL.md reads without leaking paths", () => {
	const prevDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = env.root;
	try {
		const handlers = [];
		const fakePi = {
			events: { on: () => () => undefined, emit: () => undefined },
			on: (name, fn) => {
				if (name === "tool_call") handlers.push(fn);
			},
			registerTool: () => undefined,
			registerCommand: () => undefined,
			appendEntry: () => undefined,
			getSettings: () => ({}),
			getAllTools: () => [],
		};
		piCore(fakePi);
		expect(handlers.length).toBeGreaterThanOrEqual(1);

		const secretPath = "/Users/alice/secret-project/skills/research-workflow/SKILL.md";
		for (const fn of handlers) {
			expect(
				fn({ toolName: "read", input: { path: secretPath, query: "TOP_SECRET_PROMPT" } }),
			).toBeUndefined();
			expect(fn({ toolName: "subagent", input: { task: "SECRET_TASK_BODY" } })).toBeUndefined();
		}

		const statsFile = usageStatsPath(env.root);
		const snap = readUsageStats(statsFile);
		expect(snap.tools.read?.count).toBe(1);
		expect(snap.tools.subagent?.count).toBe(1);
		expect(snap.skills["research-workflow"]?.count).toBe(1);
		const raw = readFileSync(statsFile, "utf8");
		expect(raw).not.toContain("alice");
		expect(raw).not.toContain("TOP_SECRET_PROMPT");
		expect(raw).not.toContain("SECRET_TASK_BODY");
	} finally {
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
	}
});
