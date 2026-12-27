import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	canModify,
	containsCredential,
	forgetMemoryAsUser,
	listMemories,
	MAIN_SESSION_AUTHOR,
	MEMORY_LOCK_FILE,
	memoryHistory,
	readMemory,
	saveMemoryAsUser,
	USER_AUTHOR,
	undoMemoryRevision,
	withMemoryDirLock,
} from "../src/lib.js";
import { parseMemory } from "../src/memory/entries.js";
import { createMemoryPromptCache } from "../src/memory/prompt-freeze.js";
import { HISTORY_FILE, isUserProtected, MAX_REVISIONS, readRevisions } from "../src/memory/revisions.js";
import { openMemoryLayer } from "../src/memory/store.js";
import { makeMemorySaveTool } from "../src/memory/tool.js";
import { branded, memoryHost } from "./memory-helpers.mjs";

const note = (name, extra = {}) => ({ type: "feedback", name, body: `${name} body`, ...extra });

const cleanup = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()?.();
});

async function host() {
	const h = await memoryHost();
	cleanup.push(h.cleanup);
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	await h.start();
	return h;
}

const project = (h) => ({ layer: "project", projectPath: h.project });

function runChildScript(script) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += d.toString();
		});
		child.stderr.on("data", (d) => {
			err += d.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(out.trim());
			else reject(new Error(`child exited ${code}: ${err || out}`));
		});
	});
}

describe("Stage 1: directory-level short file lock", () => {
	it("serializes multi-process concurrent saves without losing revisions or leaking .lock", async () => {
		const h = await host();
		const libUrl = new URL("../dist/lib.mjs", import.meta.url).href;
		const workers = Array.from({ length: 4 }, (_, idx) =>
			runChildScript(`
				import { saveMemoryAsUser } from ${JSON.stringify(libUrl)};
				const loc = { layer: "project", projectPath: ${JSON.stringify(h.project)} };
				for (let i = 0; i < 6; i++) {
					saveMemoryAsUser(loc, {
						type: "project",
						name: "Concurrent w" + ${idx} + " n" + i,
						body: "body " + ${idx} + "-" + i,
					});
				}
			`),
		);
		await Promise.all(workers);

		const list = listMemories(project(h));
		expect(list.entries).toHaveLength(24);
		expect(existsSync(join(list.dir, MEMORY_LOCK_FILE))).toBe(false);
		const revisions = memoryHistory(project(h)).revisions;
		expect(revisions).toHaveLength(24);
		expect(revisions.map((r) => r.id)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
	}, 20_000);

	it("reclaims stale lock files (expired mtime or dead PID) and hides .lock from memory listings", async () => {
		const h = await host();
		const layer = openMemoryLayer(project(h));
		mkdirSync(layer.dir, { recursive: true });
		const lockPath = join(layer.dir, MEMORY_LOCK_FILE);

		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 30_000 }));
		const past = new Date(Date.now() - 30_000);
		utimesSync(lockPath, past, past);
		expect(withMemoryDirLock(layer.dir, () => "ok-expired")).toBe("ok-expired");
		expect(existsSync(lockPath)).toBe(false);

		writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, at: Date.now() }));
		expect(withMemoryDirLock(layer.dir, () => "ok-dead-pid")).toBe("ok-dead-pid");
		expect(existsSync(lockPath)).toBe(false);

		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
		try {
			expect(listMemories(project(h)).entries).toEqual([]);
		} finally {
			rmSync(lockPath, { force: true });
		}
	});
});

describe("Stage 1: frontmatter edited: user persistence across 200+ rollovers", () => {
	it("persists edited: user and stays protected after 200+ non-user revisions roll out .history.jsonl", async () => {
		const h = await host();
		h.answer(branded("bot:analyst"));
		const created = await h.call("memory_save", note("Genome build", { body: "GRCh37" }));
		const file = created.details.file;

		saveMemoryAsUser(project(h), {
			type: "feedback",
			name: "Genome build",
			body: "Use GRCh38 only.",
			file,
			locked: true,
		});

		const layer = openMemoryLayer(project(h));
		const rawOnDisk = readFileSync(join(layer.dir, file), "utf8");
		expect(rawOnDisk).toContain("edited: user\n");
		expect(rawOnDisk).toContain("locked: true\n");
		expect(parseMemory(rawOnDisk)?.edited).toBe("user");
		expect(parseMemory(rawOnDisk)?.locked).toBe(true);

		for (let i = 0; i < MAX_REVISIONS + 15; i += 1) {
			layer.save("bot:analyst", { type: "project", name: "Churn entry", body: `churn-${i}` });
		}
		const rows = readRevisions(layer.dir);
		expect(rows).toHaveLength(MAX_REVISIONS);
		expect(rows.some((r) => r.actor === USER_AUTHOR)).toBe(false);

		expect(isUserProtected(layer.dir, file, rawOnDisk, rows)).toBe(true);
		await expect(h.call("memory_save", { action: "forget", file })).rejects.toThrow("locked by the user");
		const overwriteAttempt = await h.call("memory_save", note("Genome build", { body: "Revert to GRCh37" }));
		expect(overwriteAttempt.details.renamed).toBe(true);
		expect(readMemory(project(h), file).entry.body).toBe("Use GRCh38 only.");
	});
});

describe("Stage 1: prompt-freeze P2 closure after 200+ non-user writes", () => {
	it("breaks prompt-freeze on user edit/create even after 200+ cross-session non-user writes roll out history", async () => {
		const h = await host();
		const layer = openMemoryLayer(project(h));
		const cache = createMemoryPromptCache();

		const base = saveMemoryAsUser(project(h), {
			type: "feedback",
			name: "QC threshold",
			body: "mt% < 20",
		});

		const firstPrompt = cache.resolve({
			sessionId: "sess-1",
			cwd: h.project,
			globalDir: h.global,
			identity: null,
			trusted: true,
		});
		expect(firstPrompt).toContain("mt% < 20");

		for (let i = 0; i < MAX_REVISIONS + 10; i += 1) {
			layer.save("bot:worker", { type: "project", name: "Noise", body: `noise-${i}` });
		}
		const frozenPrompt = cache.resolve({
			sessionId: "sess-1",
			cwd: h.project,
			globalDir: h.global,
			identity: null,
			trusted: true,
		});
		expect(frozenPrompt).toBe(firstPrompt);

		saveMemoryAsUser(project(h), {
			type: "feedback",
			name: "QC threshold",
			body: "mt% < 10 (updated by researcher)",
			file: base.file,
		});
		for (let i = 0; i < MAX_REVISIONS + 10; i += 1) {
			layer.save("bot:worker", { type: "project", name: "Noise", body: `after-user-${i}` });
		}
		expect(readRevisions(layer.dir).some((r) => r.actor === USER_AUTHOR)).toBe(false);

		// Strict session-lifetime Prefix immutability: mid-session user edit stays frozen until explicit reset()
		const stillFrozen = cache.resolve({
			sessionId: "sess-1",
			cwd: h.project,
			globalDir: h.global,
			identity: null,
			trusted: true,
		});
		expect(stillFrozen).toBe(firstPrompt);

		cache.reset("sess-1");
		const refreshedPrompt = cache.resolve({
			sessionId: "sess-1",
			cwd: h.project,
			globalDir: h.global,
			identity: null,
			trusted: true,
		});
		expect(refreshedPrompt).toContain("mt% < 10 (updated by researcher)");
		expect(refreshedPrompt).not.toContain("mt% < 20");
	});
});

describe("Stage 1: main-session pseudo-author & legacy author:null compatibility", () => {
	it("rejects canModify(null, null) while allowing session:main on its own and legacy unedited files", async () => {
		expect(canModify(null, null)).toBe(false);
		expect(canModify(null, "bot:a")).toBe(false);
		expect(canModify(MAIN_SESSION_AUTHOR, MAIN_SESSION_AUTHOR)).toBe(true);
		expect(canModify(MAIN_SESSION_AUTHOR, null, false)).toBe(true);
		expect(canModify(MAIN_SESSION_AUTHOR, null, true)).toBe(false);
		expect(canModify("bot:a", null, false)).toBe(false);
		expect(canModify("bot:a", MAIN_SESSION_AUTHOR, false)).toBe(false);
		expect(canModify(USER_AUTHOR, null, true)).toBe(true);

		const h = await host();
		const layer = openMemoryLayer(project(h));
		const legacy = layer.save(null, { type: "project", name: "Legacy note", body: "v1" });
		expect(readMemory(project(h), legacy.file).entry.author).toBeNull();

		const updated = layer.save(MAIN_SESSION_AUTHOR, {
			type: "project",
			name: "Legacy note",
			body: "v2",
			file: legacy.file,
		});
		expect(updated.file).toBe(legacy.file);
		expect(readMemory(project(h), legacy.file).entry.body).toBe("v2");

		expect(() => layer.forget("bot:other", legacy.file)).toThrow();
		expect(() => layer.forget(null, legacy.file)).toThrow();
		expect(() => layer.undo(null, legacy.revisionId)).toThrow();
	});
});

describe("Stage 1: forget purges credential plaintext in .history.jsonl", () => {
	it("redacts credential plaintext across all history rows on forget while keeping normal undo intact", async () => {
		const h = await host();
		const layer = openMemoryLayer(project(h));
		const secret = "sk-liveSecretToken1234567890";
		expect(containsCredential(`token: ${secret}`)).toBe(true);

		const leaky = layer.save(USER_AUTHOR, {
			type: "reference",
			name: "Leaky config",
			body: `API key is ${secret}`,
		});
		const safe = layer.save(USER_AUTHOR, {
			type: "project",
			name: "Safe note",
			body: "Always run pytest before commit.",
		});

		const forgotLeaky = forgetMemoryAsUser(project(h), leaky.file);
		expect(forgotLeaky?.action).toBe("forget");
		const historyRaw = readFileSync(join(layer.dir, HISTORY_FILE), "utf8");
		expect(historyRaw).not.toContain(secret);

		const leakyRows = memoryHistory(project(h), leaky.file).revisions;
		expect(leakyRows).toHaveLength(2);
		expect(leakyRows[0]?.after).toMatch(/^\[purged: credential redacted sha256:[0-9a-f]{12}\]$/u);
		expect(leakyRows[0]?.afterHash).toMatch(/^[0-9a-f]{64}$/u);
		expect(leakyRows[1]?.before).toMatch(/^\[purged: credential redacted sha256:[0-9a-f]{12}\]$/u);
		expect(leakyRows[1]?.beforeHash).toBe(leakyRows[0]?.afterHash);

		const forgotSafe = forgetMemoryAsUser(project(h), safe.file);
		expect(forgotSafe).not.toBeNull();
		const undone = undoMemoryRevision(project(h), forgotSafe.revisionId);
		expect(undone.action).toBe("undo");
		expect(readMemory(project(h), safe.file).entry?.body).toBe("Always run pytest before commit.");
	});
});
