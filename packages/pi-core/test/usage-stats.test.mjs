import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import piCore from "../dist/index.mjs";
import {
	extractSkillNameFromPath,
	readUsageStats,
	recordUsageStat,
	resetUsageStats,
	sanitizeUsageKey,
	USAGE_CATEGORIES,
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

	const snap = readUsageStats(statsFile, undefined, t2);
	expect(snap).toEqual({
		version: USAGE_STATS_VERSION,
		skills: { "research-vault": { count: 1, lastUsedAt: t1.toISOString() } },
		mcp: {},
		connectors: {},
		plugins: {},
		tools: { knowledge_search: { count: 2, lastUsedAt: t2.toISOString() } },
		ui: { "settings.extensions": { count: 1, lastUsedAt: t2.toISOString() } },
		daily: {
			"2026-12-13": { total: 4, skills: 1, mcp: 0, connectors: 0, plugins: 0, tools: 2, ui: 1 },
		},
	});

	if (process.platform !== "win32") {
		const mode = statSync(statsFile).mode & 0o777;
		expect(mode).toBe(0o600);
	}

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

it("blocks prototype-pollution keys, symlinked agentDir/lock files, and recovers from corrupt JSON and stale locks", () => {
	const statsFile = usageStatsPath(env.root);
	for (const badKey of ["__proto__", "constructor", "prototype", "."]) {
		expect(sanitizeUsageKey(badKey)).toBeUndefined();
		expect(() => recordUsageStat("tools", badKey, { filePath: statsFile })).toThrow(
			/Invalid usage stat key/i,
		);
	}
	// Normal Object.prototype method names like toString are safely isolated via Object.hasOwn.
	recordUsageStat("tools", "toString", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.toString?.count).toBe(1);

	// Corrupt JSON recovers cleanly to an empty snapshot on read and next write.
	writeFileSync(statsFile, "{broken-json", "utf8");
	expect(readUsageStats(statsFile)).toEqual({
		version: USAGE_STATS_VERSION,
		skills: {},
		mcp: {},
		connectors: {},
		plugins: {},
		tools: {},
		ui: {},
		daily: {},
	});
	recordUsageStat("tools", "knowledge_read", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.knowledge_read?.count).toBe(1);

	// Stale lock recovery (>5s old) succeeds without deadlocking.
	const lockFile = `${statsFile}.lock`;
	writeFileSync(lockFile, "", { mode: 0o600 });
	const stale = new Date(Date.now() - 10_000);
	utimesSync(lockFile, stale, stale);
	recordUsageStat("tools", "knowledge_read", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.knowledge_read?.count).toBe(2);

	// Symlinked lock file is refused immediately.
	const decoy = join(env.root, "decoy-lock");
	writeFileSync(decoy, "");
	symlinkSync(decoy, lockFile);
	expect(() => recordUsageStat("tools", "knowledge_read", { filePath: statsFile })).toThrow(/symlink/i);
	rmSync(lockFile, { force: true });

	// Symlinked grandparent (<agentDir>) is refused.
	const realAgent = join(env.root, "real-agent");
	mkdirSync(join(realAgent, "drone"), { recursive: true });
	const linkAgent = join(env.root, "link-agent");
	symlinkSync(realAgent, linkAgent);
	expect(() => readUsageStats(usageStatsPath(linkAgent))).toThrow(/symlink/i);
	expect(() => recordUsageStat("tools", "bash", { filePath: usageStatsPath(linkAgent) })).toThrow(/symlink/i);

	// Deep ancestor symlink (<link-anc>/nested/drone/usage-stats.json) is also refused.
	const deepReal = join(env.root, "deep-real");
	mkdirSync(join(deepReal, "nested", "drone"), { recursive: true });
	const deepLink = join(env.root, "deep-link");
	symlinkSync(deepReal, deepLink);
	const deepStats = usageStatsPath(join(deepLink, "nested"));
	expect(() => readUsageStats(deepStats)).toThrow(/symlink/i);
	expect(() => recordUsageStat("tools", "bash", { filePath: deepStats })).toThrow(/symlink/i);

	// Non-regular lock path (directory) is refused immediately.
	mkdirSync(lockFile);
	expect(() => recordUsageStat("tools", "knowledge_read", { filePath: statsFile })).toThrow(
		/Expected regular file for usage-stats lock/i,
	);
	rmSync(lockFile, { recursive: true, force: true });

	// Runtime invalid category (e.g. "__proto__") is rejected without polluting Object.prototype.
	expect(() => recordUsageStat("__proto__", "polluted", { filePath: statsFile })).toThrow(
		/Invalid usage stat category/i,
	);
	expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
});

it("swallows malformed tool_call events and hostile getters without blocking execution", () => {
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

		const hostileInput = {};
		Object.defineProperty(hostileInput, "path", {
			get() {
				throw new Error("hostile getter");
			},
		});
		for (const fn of handlers) {
			expect(fn(null)).toBeUndefined();
			expect(fn({ toolName: "read", input: hostileInput })).toBeUndefined();
			expect(
				fn({ toolName: "read", input: { path: "", file_path: "C:\\ws\\skills\\win-skill\\SKILL.md" } }),
			).toBeUndefined();
		}
		const snap = readUsageStats(usageStatsPath(env.root));
		expect(snap.skills["win-skill"]?.count).toBe(1);
	} finally {
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
	}
});

it("supports all 6 categories, scoped package keys, reset, and lossless legacy 3-category reads", () => {
	expect(USAGE_CATEGORIES).toEqual(["skills", "mcp", "connectors", "plugins", "tools", "ui"]);
	const statsFile = usageStatsPath(env.root);
	mkdirSync(join(env.root, "drone"), { recursive: true });
	const t1 = new Date("2026-12-14T08:00:00.000Z");
	writeFileSync(
		statsFile,
		JSON.stringify({
			version: 1,
			skills: { "nature-figure": { count: 3, lastUsedAt: t1.toISOString() } },
			tools: { bash: { count: 5, lastUsedAt: t1.toISOString() } },
			ui: { "settings.usage": { count: 2, lastUsedAt: t1.toISOString() } },
		}),
		"utf8",
	);
	const legacy = readUsageStats(statsFile, undefined, t1);
	expect(legacy.skills["nature-figure"]?.count).toBe(3);
	expect(legacy.tools.bash?.count).toBe(5);
	expect(legacy.ui["settings.usage"]?.count).toBe(2);
	expect(legacy.mcp).toEqual({});
	expect(legacy.connectors).toEqual({});
	expect(legacy.plugins).toEqual({});
	expect(legacy.daily).toEqual({});

	recordUsageStat("mcp", "github", { filePath: statsFile, now: t1 });
	recordUsageStat("connectors", "pubmed", { filePath: statsFile, now: t1 });
	recordUsageStat("plugins", "@gyoungwe/pi-core", { filePath: statsFile, now: t1 });
	const updated = readUsageStats(statsFile, undefined, t1);
	expect(updated.mcp.github?.count).toBe(1);
	expect(updated.connectors.pubmed?.count).toBe(1);
	expect(updated.plugins["@gyoungwe/pi-core"]?.count).toBe(1);
	expect(updated.daily["2026-12-14"]?.total).toBe(3);

	const afterReset = resetUsageStats("plugins", { filePath: statsFile, now: t1 });
	expect(afterReset.plugins).toEqual({});
	expect(afterReset.mcp.github?.count).toBe(1);
	expect(afterReset.daily["2026-12-14"]?.total).toBe(2);
});
