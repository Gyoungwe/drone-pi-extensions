import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readAnswerMetrics } from "../src/core/answer-metrics.js";
import { writeAnswerMetrics } from "../src/core/answer-metrics-write.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("persists answer counts across a restart and refuses a stale version", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-knowledge-metrics-"));
	roots.push(root);
	expect(await readAnswerMetrics(root)).toBeNull();
	await writeAnswerMetrics(root, { answered: 3, total: 5, updatedAt: 1 }, null);
	const saved = await readAnswerMetrics(root);
	expect(saved?.value).toEqual({ answered: 3, total: 5, updatedAt: 1 });
	await expect(writeAnswerMetrics(root, { answered: 4, total: 6 }, null)).rejects.toThrow("changed");
	await writeAnswerMetrics(root, { answered: 4, total: 6 }, saved?.version ?? null);
	expect(JSON.parse(await readFile(join(root, "answer-metrics.json"), "utf8"))).toEqual({
		answered: 4,
		total: 6,
	});
});
