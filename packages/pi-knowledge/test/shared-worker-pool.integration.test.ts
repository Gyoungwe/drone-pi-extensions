import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { buildSync } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { unconfiguredHint } from "../src/core/settings.js";
import { attachedWriter, settingsConfig } from "./helpers/settings-config.js";

const ctx = { root: "", vault: "", dataDir: "" };

beforeEach(async () => {
	ctx.root = await realpath(await mkdtemp(join(tmpdir(), "knowledge-shared-pool-")));
	ctx.vault = join(ctx.root, "Vault");
	ctx.dataDir = join(ctx.root, "agent", "pi-knowledge");
	await mkdir(join(ctx.vault, "Library/Methods"), { recursive: true });
	await writeFile(
		join(ctx.vault, "Library/Methods/protocol.md"),
		"# Protocol Alpha\nShared worker pool verification evidence.\n",
	);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(ctx.root, { recursive: true, force: true });
});

async function createBoundRuntime(workers: Worker[]) {
	const config = settingsConfig(ctx.dataDir);
	const binding = await config.saveKnowledgeBinding({
		vault: ctx.vault,
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy: "read-local",
	});
	const host = createKnowledgeRuntimeHost();
	host.configureKnowledgeWorker((_url, options) => {
		const worker = new Worker(new URL("../lib/knowledge/runtime/worker.mjs", import.meta.url), options);
		workers.push(worker);
		return worker;
	});
	return { config, binding, runtime: createKnowledgeRuntime(config, host, attachedWriter(config)) };
}

function lockFiles(): string[] {
	return readdirSync(join(ctx.dataDir, "leases")).filter((name) => name.endsWith(".lock"));
}

it("shares one worker and OS lease across two runtimes and releases locks only when refCount hits 0", async () => {
	const workers: Worker[] = [];
	const first = await createBoundRuntime(workers);
	const second = await createBoundRuntime(workers);
	try {
		const [svc1, svc2] = await Promise.all([
			first.runtime.services.getKnowledgeService(),
			second.runtime.services.getKnowledgeService(),
		]);
		expect(workers).toHaveLength(1);
		const results = await Promise.all([
			svc1.request("status"),
			svc2.request("status"),
			svc1.request("recentNotes", { limit: 5 }),
			svc2.request("search", { query: "Protocol Alpha", limit: 5 }),
		]);
		expect(results.every(Boolean)).toBe(true);

		await writeFile(
			join(ctx.vault, "Library/Methods/beta.md"),
			"# Protocol Beta\nSecond note written while two runtimes share the vault.\n",
		);
		await Promise.all([
			svc1.request("changed", { paths: ["Library/Methods/beta.md"] }),
			svc2.request("reconcile", { force: true }),
		]);

		await first.runtime.dispose();
		const afterFirst = await svc2.request("search", { query: "Protocol Beta", limit: 5 });
		expect(afterFirst.hits.length).toBeGreaterThan(0);
		expect(lockFiles()).toHaveLength(2);

		await second.runtime.dispose();
		expect(lockFiles()).toEqual([]);
	} finally {
		await Promise.allSettled([first.runtime.dispose(), second.runtime.dispose()]);
	}
});

it("still rejects cross-process OS lease contention fail-closed without deleting the lock", async () => {
	const bundle = join(ctx.root, "lease.mjs");
	buildSync({
		entryPoints: [fileURLToPath(new URL("../src/core/writer-lease.ts", import.meta.url))],
		outfile: bundle,
		bundle: true,
		platform: "node",
		format: "esm",
	});
	const workers: Worker[] = [];
	const first = await createBoundRuntime(workers);
	const leaseDir = join(ctx.dataDir, "leases");
	const indexPath = join(ctx.dataDir, first.binding.vaultId, "index.sqlite");
	await mkdir(join(ctx.dataDir, first.binding.vaultId), { recursive: true });

	const script = `
import { pathToFileURL } from 'node:url';
const { acquireKnowledgeWriterLease } = await import(pathToFileURL(process.argv[1]));
acquireKnowledgeWriterLease({ vault: process.argv[2], indexPath: process.argv[3] }, process.argv[4], process.argv[5]);
process.stdout.write('locked');`;
	const out = execFileSync(
		process.execPath,
		["--input-type=module", "-e", script, bundle, ctx.vault, indexPath, leaseDir, ctx.dataDir],
		{ encoding: "utf8" },
	);
	expect(out).toBe("locked");
	expect(lockFiles()).toHaveLength(2);

	try {
		await expect(first.runtime.services.getKnowledgeService()).rejects.toThrow(
			"Knowledge writer is already reserved",
		);
		expect(lockFiles()).toHaveLength(2);
	} finally {
		await first.runtime.dispose();
	}
});

it("evicts a crashed worker from the shared pool and recovers cleanly on the next request", async () => {
	const workers: Worker[] = [];
	const first = await createBoundRuntime(workers);
	const second = await createBoundRuntime(workers);
	try {
		await first.runtime.services.getKnowledgeService();
		await second.runtime.services.getKnowledgeService();
		expect(workers).toHaveLength(1);

		await workers[0].terminate();

		const [recovered1, recovered2] = await Promise.all([
			first.runtime.services.getKnowledgeService(),
			second.runtime.services.getKnowledgeService(),
		]);
		expect(workers).toHaveLength(2);
		expect(await recovered1.request("status")).toBeDefined();
		expect(await recovered2.request("status")).toBeDefined();
	} finally {
		await Promise.allSettled([first.runtime.dispose(), second.runtime.dispose()]);
	}
	expect(lockFiles()).toEqual([]);
});

it("hands the vault to a new runtime while the last shared worker is still closing", async () => {
	const workers: Worker[] = [];
	const first = await createBoundRuntime(workers);
	const second = await createBoundRuntime(workers);
	try {
		await (await first.runtime.services.getKnowledgeService()).request("status");
		// The last reference closes, but the worker has not exited (lease file still on disk).
		const closing = first.runtime.dispose();
		const handedOver = await second.runtime.services.getKnowledgeService();
		expect(await handedOver.request("status")).toBeDefined();
		await closing;
		expect(workers).toHaveLength(2);
		expect(lockFiles()).toHaveLength(2);
	} finally {
		await Promise.allSettled([first.runtime.dispose(), second.runtime.dispose()]);
	}
	expect(lockFiles()).toEqual([]);
});

it("ignores a repeated close of one handle so it cannot drop another runtime's reference", async () => {
	const workers: Worker[] = [];
	const first = await createBoundRuntime(workers);
	const second = await createBoundRuntime(workers);
	try {
		const svc1 = await first.runtime.services.getKnowledgeService();
		const svc2 = await second.runtime.services.getKnowledgeService();
		await svc1.transport.close();
		await svc1.transport.close();
		expect(await svc2.request("status")).toBeDefined();
		expect(lockFiles()).toHaveLength(2);
	} finally {
		await Promise.allSettled([first.runtime.dispose(), second.runtime.dispose()]);
	}
	expect(lockFiles()).toEqual([]);
});

it("shares one worker when the same vault is bound through a symlink", async () => {
	const workers: Worker[] = [];
	const first = await createBoundRuntime(workers);
	const linked = join(ctx.root, "VaultLink");
	await symlink(ctx.vault, linked);
	const config = settingsConfig(ctx.dataDir);
	const host = createKnowledgeRuntimeHost();
	host.configureKnowledgeWorker((_url, options) => {
		const worker = new Worker(new URL("../lib/knowledge/runtime/worker.mjs", import.meta.url), options);
		workers.push(worker);
		return worker;
	});
	const second = createKnowledgeRuntime(config, host, attachedWriter(config));
	try {
		const svc1 = await first.runtime.services.getKnowledgeService();
		const svc2 = await second.services.getKnowledgeService({ ...first.binding, vault: `${linked}/` });
		expect(workers).toHaveLength(1);
		expect(await svc2.request("status")).toBeDefined();
		expect(await svc1.request("status")).toBeDefined();
	} finally {
		await Promise.allSettled([first.runtime.dispose(), second.dispose()]);
	}
	expect(lockFiles()).toEqual([]);
});

describe("UNCONFIGURED_HINT dynamic agentDir resolution", () => {
	it("points to PI_CODING_AGENT_DIR/settings.json instead of hardcoding ~/.pi/agent/settings.json", async () => {
		const isolatedAgentDir = join(ctx.root, "isolated-agent");
		const dynamicHint = unconfiguredHint({ PI_CODING_AGENT_DIR: isolatedAgentDir });
		expect(dynamicHint).toContain(join(isolatedAgentDir, "settings.json"));
		expect(dynamicHint).not.toContain("~/.pi/agent/settings.json");

		const lateDir = join(ctx.root, "late-agent");
		vi.stubEnv("PI_CODING_AGENT_DIR", lateDir);
		expect(unconfiguredHint()).toContain(join(lateDir, "settings.json"));
		vi.stubEnv("PI_CODING_AGENT_DIR", "  ");
		expect(unconfiguredHint()).toContain("~/.pi/agent/settings.json");

		vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
		vi.resetModules();
		const reloaded = await import("../src/core/settings.js");
		expect(reloaded.UNCONFIGURED_HINT).toContain(join(isolatedAgentDir, "settings.json"));
		expect(reloaded.UNCONFIGURED_HINT).not.toContain("~/.pi/agent/settings.json");
	});
});
