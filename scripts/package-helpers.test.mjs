import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	assertBundleImports,
	assertReadOnlyBundle,
	deniedFsOrProcessImports,
	digestInputFiles,
	syncBuildManifest,
} from "./lib/package-build.mjs";

test("deniedFsOrProcessImports flags write and child_process imports", () => {
	assert.deepEqual(deniedFsOrProcessImports('import { readFile } from "node:fs/promises";'), []);
	assert.deepEqual(deniedFsOrProcessImports('import { writeFile, rename } from "node:fs/promises";'), [
		"writeFile",
		"rename",
	]);
	assert.deepEqual(deniedFsOrProcessImports('import { writeFile } from "node:fs/promises";', true), []);
	assert.ok(
		deniedFsOrProcessImports('import { execFile } from "node:child_process";', true).includes("execFile"),
	);
	assert.deepEqual(
		deniedFsOrProcessImports('import { utimesSync, lutimesSync, lchmodSync, lchownSync } from "node:fs";'),
		["utimesSync", "lutimesSync", "lchmodSync", "lchownSync"],
	);
});

test("assertBundleImports rejects forbidden workspace or host imports", () => {
	assert.doesNotThrow(() =>
		assertBundleImports("dist/index.mjs", 'import { readFile } from "node:fs/promises";'),
	);
	assert.throws(() =>
		assertBundleImports("dist/index.mjs", 'import { x } from "@gyoungwe/node-runtime/fs-atomic";'),
	);
	assert.throws(() =>
		assertBundleImports("dist/lib.mjs", 'import { x } from "@earendil-works/pi-coding-agent";', {
			forbidPi: true,
		}),
	);
});

test("assertReadOnlyBundle rejects dynamic fs/child_process imports", async () => {
	await assert.rejects(() =>
		assertReadOnlyBundle({
			name: "dist/index.readonly.mjs",
			text: 'const fs = await import("node:fs/promises");',
			root: process.cwd(),
		}),
	);
});

test("digestInputFiles and syncBuildManifest detect stale manifests", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pkg-helpers-test-"));
	try {
		await writeFile(join(dir, "a.txt"), "hello", "utf8");
		const digest = await digestInputFiles(dir, ["a.txt"]);
		assert.equal(digest.length, 64);
		const manifestPath = join(dir, "build-manifest.json");
		await syncBuildManifest(manifestPath, { version: 1, digest }, { check: false, staleMessage: "stale" });
		await syncBuildManifest(manifestPath, { version: 1, digest }, { check: true, staleMessage: "stale" });
		await assert.rejects(
			() =>
				syncBuildManifest(
					manifestPath,
					{ version: 1, digest: "other" },
					{ check: true, staleMessage: "stale" },
				),
			/stale/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
