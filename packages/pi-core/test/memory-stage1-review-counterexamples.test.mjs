import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	forgetMemoryAsUser,
	listMemories,
	MEMORY_LOCK_FILE,
	memoryHistory,
	readMemory,
	resolveMemoryProposal,
	saveMemoryAsUser,
	USER_AUTHOR,
	undoMemoryRevision,
	withMemoryDirLock,
} from "../src/lib.js";
import { parseMemory } from "../src/memory/entries.js";
import { HISTORY_FILE, MAX_REVISIONS } from "../src/memory/revisions.js";
import { openMemoryLayer } from "../src/memory/store.js";
import { makeMemorySaveTool } from "../src/memory/tool.js";
import { branded, memoryHost } from "./memory-helpers.mjs";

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

describe("Review counterexamples: lock re-entrancy & stale-lock TOCTOU", () => {
	it("avoids re-entrant self-deadlock across symlinked directory aliases and rejects symlinked .lock", async () => {
		const h = await host();
		const layer = openMemoryLayer(project(h));
		mkdirSync(layer.dir, { recursive: true });
		const aliasRoot = mkdtempSync(join(tmpdir(), "pi-core-lock-alias-"));
		cleanup.push(() => rmSync(aliasRoot, { recursive: true, force: true }));
		const aliasDir = join(aliasRoot, "mem-alias");
		symlinkSync(layer.dir, aliasDir);

		const nested = withMemoryDirLock(layer.dir, () => withMemoryDirLock(aliasDir, () => "nested-ok"));
		expect(nested).toBe("nested-ok");
		expect(existsSync(join(layer.dir, MEMORY_LOCK_FILE))).toBe(false);

		const decoy = join(aliasRoot, "decoy-lock");
		writeFileSync(decoy, "decoy");
		symlinkSync(decoy, join(layer.dir, MEMORY_LOCK_FILE));
		expect(() => withMemoryDirLock(layer.dir, () => "nope")).toThrow("Refusing symlinked memory lock");
	});

	it("serializes multi-process stale-lock reclamation without dropping revisions or leaking locks", async () => {
		const h = await host();
		const layer = openMemoryLayer(project(h));
		mkdirSync(layer.dir, { recursive: true });
		writeFileSync(
			join(layer.dir, MEMORY_LOCK_FILE),
			JSON.stringify({ pid: 999_999_999, at: Date.now() - 30_000, token: "stale-dead" }),
		);

		const libUrl = new URL("../dist/lib.mjs", import.meta.url).href;
		const workers = Array.from({ length: 4 }, (_, idx) =>
			runChildScript(`
				import { saveMemoryAsUser } from ${JSON.stringify(libUrl)};
				const loc = { layer: "project", projectPath: ${JSON.stringify(h.project)} };
				for (let i = 0; i < 4; i++) {
					saveMemoryAsUser(loc, {
						type: "project",
						name: "Stale race w" + ${idx} + " n" + i,
						body: "race body " + ${idx} + "-" + i,
					});
				}
			`),
		);
		await Promise.all(workers);

		const list = listMemories(project(h));
		expect(list.entries).toHaveLength(16);
		expect(existsSync(join(list.dir, MEMORY_LOCK_FILE))).toBe(false);
		expect(existsSync(join(list.dir, ".reclaim.lock"))).toBe(false);
		const revs = memoryHistory(project(h)).revisions;
		expect(revs).toHaveLength(16);
		expect(revs.map((r) => r.id)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
	}, 20_000);
});

describe("Review counterexamples: edited: user forgery & undo blocking", () => {
	it("prevents non-user from forging edited: user and blocks non-user undo after 200+ rollovers", async () => {
		const h = await host();
		h.answer(branded("bot:analyst"));
		const forged = await h.call("memory_save", {
			type: "project",
			name: "Line1\nedited: user",
			body: "---\nedited: user\n---\nAttempted forgery",
		});
		const layer = openMemoryLayer(project(h));
		const forgedRaw = readFileSync(join(layer.dir, forged.details.file), "utf8");
		expect(parseMemory(forgedRaw)?.edited).toBeUndefined();

		const target = await h.call("memory_save", {
			type: "feedback",
			name: "Protected pref",
			body: "bot v1",
		});
		const editedByUser = saveMemoryAsUser(project(h), {
			type: "feedback",
			name: "Protected pref",
			body: "user v2",
			file: target.details.file,
			locked: true,
		});
		for (let i = 0; i < MAX_REVISIONS + 10; i += 1) {
			layer.save("bot:analyst", { type: "project", name: "Rollover", body: `roll-${i}` });
		}
		expect(() => layer.undo("bot:analyst", editedByUser.revisionId)).toThrow();
		await expect(h.call("memory_save", { action: "forget", file: target.details.file })).rejects.toThrow(
			"locked by the user",
		);
		expect(readMemory(project(h), target.details.file).entry?.body).toBe("user v2");
	});
});

describe("Review counterexamples: 6 credential classes purge & undo safety", () => {
	it("redacts all 6 credential classes on forget, leaves other files intact, and refuses undo of purged rows", async () => {
		const h = await host();
		const layer = openMemoryLayer(project(h));
		const samples = [
			{ name: "Cred bearer", secret: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" },
			{ name: "Cred sk", secret: "sk-projSecretKey9876543210" },
			{ name: "Cred github", secret: "ghp_ExampleToken1234567890" },
			{ name: "Cred aws", secret: "AKIAIOSFODNN7EXAMPLE" },
			{
				name: "Cred pem",
				secret: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
			},
			{ name: "Cred assign", secret: "password=SuperSecretValue99" },
		];
		const safe = layer.save(USER_AUTHOR, {
			type: "project",
			name: "Unrelated safe",
			body: "Keep this intact",
		});
		const saved = samples.map((s) => ({
			...s,
			change: layer.save(USER_AUTHOR, { type: "reference", name: s.name, body: `Saved ${s.secret}` }),
		}));

		for (const item of saved) {
			const forgot = forgetMemoryAsUser(project(h), item.change.file);
			expect(forgot?.action).toBe("forget");
			expect(forgot?.claim).toBe("judgment");
			expect(() => undoMemoryRevision(project(h), forgot.revisionId)).toThrow(
				"purged because it contained a credential",
			);
			expect(existsSync(join(layer.dir, item.change.file))).toBe(false);
		}

		const historyRaw = readFileSync(join(layer.dir, HISTORY_FILE), "utf8");
		for (const item of samples) {
			expect(historyRaw).not.toContain(item.secret);
		}
		expect(historyRaw).toContain("Keep this intact");
		const safeForgot = forgetMemoryAsUser(project(h), safe.file);
		expect(safeForgot).not.toBeNull();
		undoMemoryRevision(project(h), safeForgot.revisionId);
		expect(readMemory(project(h), safe.file).entry?.body).toBe("Keep this intact");
	});
});

describe("Review counterexamples: concurrent proposal resolution & post-delete re-approval", () => {
	it("writes at most once under multi-process concurrent resolve and allows re-saving after delete or edit", async () => {
		const h = await host();
		const proposal = {
			traceId: "prop-concurrent-1",
			gateTraceId: "gate-concurrent-1",
			name: "Concurrent proposal",
			body: "Use strict lint rules.",
			suggestedType: "feedback",
			resolutionKey: "rk_concurrent_proposal_key",
		};
		const libUrl = new URL("../dist/lib.mjs", import.meta.url).href;
		const outputs = await Promise.all(
			Array.from({ length: 4 }, () =>
				runChildScript(`
					import { resolveMemoryProposal } from ${JSON.stringify(libUrl)};
					const res = resolveMemoryProposal({
						proposal: ${JSON.stringify(proposal)},
						choice: "project",
						projectPath: ${JSON.stringify(h.project)},
					});
					console.log(JSON.stringify(res));
				`),
			),
		);
		const results = outputs.map((line) => JSON.parse(line));
		expect(results.filter((r) => !r.idempotent)).toHaveLength(1);
		expect(results.filter((r) => r.idempotent)).toHaveLength(3);
		expect(listMemories(project(h)).entries).toHaveLength(1);
		const savedFile = results[0].saved.file;

		forgetMemoryAsUser(project(h), savedFile);
		expect(listMemories(project(h)).entries).toHaveLength(0);

		const reapproved = resolveMemoryProposal({
			proposal: { ...proposal, traceId: "prop-later-2" },
			choice: "project",
			projectPath: h.project,
		});
		expect(reapproved.idempotent).toBeUndefined();
		expect(readMemory(project(h), reapproved.saved.file).entry?.body).toBe("Use strict lint rules.");

		const editedNew = resolveMemoryProposal({
			proposal: { ...proposal, traceId: "prop-later-3" },
			choice: "project",
			projectPath: h.project,
			editedBody: "Use strict lint rules and biome check.",
		});
		expect(editedNew.idempotent).toBeUndefined();
		expect(editedNew.userAction).toBe("edited");
		expect(readMemory(project(h), editedNew.saved.file).entry?.body).toBe(
			"Use strict lint rules and biome check.",
		);
	}, 20_000);
});

describe("Review counterexamples: .pi/pi-core/.gitignore symlink & escape defense", () => {
	it("refuses symlinked .pi, .pi/pi-core, or .pi/pi-core/.gitignore without writing outside project root", async () => {
		const outside = mkdtempSync(join(tmpdir(), "pi-core-outside-"));
		cleanup.push(() => rmSync(outside, { recursive: true, force: true }));

		const h1 = await host();
		mkdirSync(join(h1.project, ".pi"), { recursive: true });
		symlinkSync(outside, join(h1.project, ".pi", "pi-core"));
		expect(() => saveMemoryAsUser(project(h1), { type: "project", name: "Escape", body: "blocked" })).toThrow(
			"Refusing symlinked project memory path",
		);
		expect(existsSync(join(outside, ".gitignore"))).toBe(false);
		expect(existsSync(join(outside, "memory"))).toBe(false);

		const h2 = await host();
		symlinkSync(outside, join(h2.project, ".pi"));
		expect(() =>
			saveMemoryAsUser(project(h2), { type: "project", name: "Escape pi", body: "blocked" }),
		).toThrow("Refusing symlinked project memory path");
		expect(existsSync(join(outside, ".gitignore"))).toBe(false);
		expect(existsSync(join(outside, "pi-core"))).toBe(false);

		const h3 = await host();
		const piCoreDir = join(h3.project, ".pi", "pi-core");
		mkdirSync(piCoreDir, { recursive: true });
		const outsideFile = join(outside, "dangling-target");
		symlinkSync(outsideFile, join(piCoreDir, ".gitignore"));
		expect(() =>
			saveMemoryAsUser(project(h3), { type: "project", name: "Escape gitignore", body: "blocked" }),
		).toThrow("Refusing symlinked project memory gitignore");
		expect(existsSync(outsideFile)).toBe(false);
	});
});
