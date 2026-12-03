import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { assertInsideCacheRoot } from "../src/core/cache-root.js";
import { createKnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { createWriterSlot } from "../src/extension/write-ports.js";
import { settingsConfig } from "./helpers/settings-config.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const tempRoot = async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-cache-root-")));
	roots.push(root);
	return root;
};

it("accepts paths under the cache root and refuses the root itself, siblings and parents", async () => {
	const root = await tempRoot();
	expect(assertInsideCacheRoot(root, join(root, "a", "index.sqlite"))).toBe(join(root, "a", "index.sqlite"));
	for (const outside of [root, join(root, ".."), `${root}-sibling/x`])
		expect(() => assertInsideCacheRoot(root, outside)).toThrow("cache write outside");
});

it("refuses to create an index directory that a symlink moves outside the data directory", async () => {
	const root = await tempRoot();
	const vault = join(root, "Vault");
	const data = join(root, "data");
	await mkdir(vault);
	await mkdir(data);
	await mkdir(join(root, "outside"));
	const config = settingsConfig(data);
	const binding = await config.saveKnowledgeBinding({ vault });
	await symlink(join(root, "outside"), join(data, binding.vaultId), "dir");
	const host = createKnowledgeRuntimeHost();
	host.configureKnowledgeWorker(
		(_url, options) => new Worker(new URL("../lib/knowledge/runtime/worker.mjs", import.meta.url), options),
	);
	const owner = createKnowledgeRuntime(config, host, createWriterSlot());
	try {
		await expect(owner.services.getKnowledgeService(binding)).rejects.toThrow("cache write outside");
		expect(await readdir(join(root, "outside"))).toEqual([]);
	} finally {
		await owner.dispose();
	}
});
