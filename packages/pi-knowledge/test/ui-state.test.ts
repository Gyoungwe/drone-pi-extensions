import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { knowledgeAnswerRate } from "../src/core/ui-state.js";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const roots: string[] = [];

afterEach(async () => {
	if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalDir;
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("knowledge answer metric persistence", () => {
	it("reads the persisted host metric after a restart boundary", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-knowledge-ui-state-"));
		roots.push(root);
		await mkdir(join(root, "pi-knowledge"), { recursive: true });
		await writeFile(
			join(root, "pi-knowledge", "answer-metrics.json"),
			JSON.stringify({ answered: 3, total: 5, updatedAt: 123 }),
		);
		process.env.PI_CODING_AGENT_DIR = root;
		expect(knowledgeAnswerRate()).toMatchObject({ answered: 3, total: 5, rate: 0.6, updatedAt: 123 });
	});
});
