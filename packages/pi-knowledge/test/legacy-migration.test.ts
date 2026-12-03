import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { migrateLegacyState } from "../src/core/legacy-migration.js";

const roots: string[] = [];
const tempRoot = async () => {
	roots.push(await mkdtemp(join(tmpdir(), "pi-knowledge-legacy-")));
	return roots[roots.length - 1];
};
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("copies legacy Drone state once, without binding.json, keeping newer data", async () => {
	const root = await tempRoot();
	const legacy = join(root, "drone-state");
	const data = join(root, "agent", "pi-knowledge");
	await mkdir(join(legacy, "0123456789abcdef01234567"), { recursive: true });
	await writeFile(join(legacy, "binding.json"), "{}");
	await writeFile(join(legacy, "specialists.json"), '{"old":true}');
	await writeFile(join(legacy, "0123456789abcdef01234567", "semantic.json"), "{}");
	await mkdir(data, { recursive: true });
	await writeFile(join(data, "specialists.json"), '{"new":true}');

	const first = await migrateLegacyState(legacy, data);
	expect(first.status).toBe("migrated");
	expect(first.copied.sort()).toEqual(["0123456789abcdef01234567", "specialists.json"]);
	expect(await readFile(join(data, "specialists.json"), "utf8")).toBe('{"new":true}');
	expect(await readFile(join(data, "0123456789abcdef01234567", "semantic.json"), "utf8")).toBe("{}");
	await expect(readFile(join(data, "binding.json"))).rejects.toMatchObject({ code: "ENOENT" });

	await writeFile(join(legacy, "later.json"), "{}");
	expect((await migrateLegacyState(legacy, data)).status).toBe("already-migrated");
	await expect(readFile(join(data, "later.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("retries a copy that failed part-way instead of marking it done", async () => {
	const root = await tempRoot();
	const legacy = join(root, "drone-state");
	const data = join(root, "agent", "pi-knowledge");
	await mkdir(join(legacy, "reviews"), { recursive: true });
	await writeFile(join(legacy, "reviews", "r1.json"), "{}");
	await writeFile(join(legacy, "topic-memory.json"), '{"kept":true}');
	await chmod(join(legacy, "reviews", "r1.json"), 0o000);
	try {
		await expect(migrateLegacyState(legacy, data)).rejects.toMatchObject({ code: "EACCES" });
	} finally {
		await chmod(join(legacy, "reviews", "r1.json"), 0o600);
	}
	expect((await migrateLegacyState(legacy, data)).status).toBe("migrated");
	expect(await readFile(join(data, "reviews", "r1.json"), "utf8")).toBe("{}");
	expect(await readFile(join(data, "topic-memory.json"), "utf8")).toBe('{"kept":true}');
	expect((await migrateLegacyState(legacy, data)).status).toBe("already-migrated");
});

it("does nothing when the legacy directory is gone", async () => {
	const root = await tempRoot();
	expect(await migrateLegacyState(join(root, "missing"), join(root, "data"))).toEqual({
		status: "no-legacy-state",
		copied: [],
	});
});
