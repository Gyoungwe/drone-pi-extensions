import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isInternalPackage } from "./internal-packages.mjs";

test("only private workspace packages are internal; a missing package.json stays checked", async () => {
	const root = await mkdtemp(join(tmpdir(), "internal-packages-"));
	try {
		assert.equal(isInternalPackage(root), false);
		await writeFile(join(root, "package.json"), JSON.stringify({ name: "@example/extension" }));
		assert.equal(isInternalPackage(root), false);
		await writeFile(join(root, "package.json"), JSON.stringify({ name: "@example/internal", private: true }));
		assert.equal(isInternalPackage(root), true);
		assert.equal(isInternalPackage(join(import.meta.dirname, "../packages/node-runtime")), true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
