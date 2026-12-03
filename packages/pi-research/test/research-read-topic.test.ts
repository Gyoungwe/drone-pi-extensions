import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { READ_TOPIC } from "../src/research-read-topic.js";
import { fakePi } from "./fake-pi.js";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function workspace() {
	const cwd = await mkdtemp(join(tmpdir(), "research-read-topic-"));
	directories.push(cwd);
	await mkdir(join(cwd, ".pi"));
	await writeFile(join(cwd, ".pi/research-workspace.json"), JSON.stringify({ resultsRoot: "out" }));
	await mkdir(join(cwd, "out/demo/run-1"), { recursive: true });
	await writeFile(
		join(cwd, "out/demo/run-1/metadata.json"),
		JSON.stringify({
			run_id: "run-1",
			result_slug: "demo",
			project: "alpha",
			query: "q",
			status: "running",
			evidence_gate: { stage: "sources_inspected", answerable: false },
		}),
	);
	return cwd;
}

function ask(events: ReturnType<typeof fakePi>["events"], request: Record<string, unknown>) {
	let answer: Promise<unknown> | undefined;
	events.emit(READ_TOPIC, { ...request, reply: (result: Promise<unknown>) => (answer = result) });
	return answer;
}

it("answers run list, status and detail requests from the workspace's results root", async () => {
	const cwd = await workspace();
	const { events } = fakePi({ cwd, entries: "readonly" });
	expect(await ask(events, { v: 1, op: "runs.list", workspace: cwd })).toMatchObject({
		total: 1,
		items: [{ runId: "run-1", runDir: "demo/run-1", stage: "sources_inspected", answerable: false }],
	});
	expect(await ask(events, { v: 1, op: "runs.status", workspace: cwd, runDir: "demo/run-1" })).toMatchObject({
		item: { runId: "run-1" },
	});
	expect(await ask(events, { v: 1, op: "runs.detail", workspace: cwd, runId: "run-1" })).toMatchObject({
		runId: "run-1",
		route: expect.any(Array),
		archive: { count: 0 },
	});
	await expect(
		ask(events, { v: 1, op: "runs.status", workspace: cwd, runDir: "../escape" }),
	).rejects.toThrow();
});

it("leaves unknown versions, operations and relative workspaces unanswered, and only the read-only entry answers", async () => {
	const cwd = await workspace();
	const { events } = fakePi({ cwd, entries: "readonly" });
	expect(ask(events, { v: 2, op: "runs.list", workspace: cwd })).toBeUndefined();
	expect(ask(events, { v: 1, op: "runs.delete", workspace: cwd })).toBeUndefined();
	expect(ask(events, { v: 1, op: "runs.list", workspace: "relative" })).toBeUndefined();
	expect(
		ask(fakePi({ cwd, entries: "full" }).events, { v: 1, op: "runs.list", workspace: cwd }),
	).toBeUndefined();
});
