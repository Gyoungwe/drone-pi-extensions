import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withFileLockSync } from "@gyoungwe/node-runtime/file-lock";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as libExports from "../src/lib.js";
import { readHandoff, saveHandoff } from "../src/store/handoffs.js";
import { readBotMessage, saveBotMessage } from "../src/store/messages.js";
import { upsertRunRecord as upsertRunObservation } from "../src/store/runs.js";
import {
	cancelArmedWaitsForItem,
	closeOrDeleteItem,
	compareAndSetRunRecord,
	createWait,
	fireWaitNow,
	getPiBotsPaths,
	listRunRecords,
	openItem,
	readItem,
	readItems,
	readRunRecord,
	readWait,
	readWaits,
	upsertRunRecord,
} from "../src/store.js";
import type { RunRecord } from "../src/types.js";

function makeTempDir(cleanup: (fn: () => void) => void): string {
	const dir = mkdtempSync(join(tmpdir(), "bots-p0a-"));
	cleanup(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeRun(dir: string, id = "run-1"): RunRecord & Record<string, unknown> {
	return {
		v: 1,
		runId: id,
		rootRunId: id,
		from: "parent",
		to: "worker",
		sessionId: "sess-1",
		depth: 1,
		round: 1,
		status: "running",
		state: "running",
		revision: 1,
		cwd: dir,
		task: "initial",
		tokenUsage: 10,
		startedAt: new Date().toISOString(),
		tainted: true,
		activitySeq: 4,
		generation: 2,
		attemptId: "att-1",
		parkedAt: "2026-12-16T00:00:00.000Z",
		sessionFile: "/tmp/sess-1.jsonl",
	};
}

const storeBundle = { dir: "", url: "" };

beforeAll(() => {
	storeBundle.dir = mkdtempSync(join(tmpdir(), "bots-p0a-bundle-"));
	const outfile = join(storeBundle.dir, "store.mjs");
	buildSync({
		entryPoints: [fileURLToPath(new URL("../src/store.ts", import.meta.url))],
		bundle: true,
		platform: "node",
		format: "esm",
		outfile,
	});
	storeBundle.url = pathToFileURL(outfile).href;
});
afterAll(() => {
	if (storeBundle.dir) rmSync(storeBundle.dir, { recursive: true, force: true });
});

function runTwoWriters(dir: string, mode: "runs" | "items-waits", count: number) {
	const script = [
		"const [url, dir, prefix, mode, n] = process.argv.slice(1);",
		"const { openItem, createWait, upsertRunRecord } = await import(url);",
		"for (let i = 0; i < Number(n); i++) {",
		"  const id = prefix + i;",
		'  if (mode === "runs") upsertRunRecord({ v: 1, runId: id, rootRunId: id, from: "parent", to: "worker", sessionId: id, depth: 1, round: 1, status: "running", state: "running", revision: 1, cwd: dir, task: id, tokenUsage: 0, startedAt: new Date().toISOString(), tainted: true }, dir);',
		'  else { openItem({ title: id, doneMeans: "done" }, dir); createWait({ botId: "worker", prompt: id, eventTopic: "knowledge.changed" }, dir); }',
		"}",
	].join("\n");
	const spawnOne = (prefix: string) =>
		new Promise<void>((resolve, reject) => {
			let errors = "";
			const args = ["--input-type=module", "-e", script, storeBundle.url, dir, prefix, mode, String(count)];
			const child = spawn(process.execPath, args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
			child.stderr.on("data", (chunk) => {
				errors += chunk;
			});
			child.on("error", reject);
			child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(errors || String(code)))));
		});
	return Promise.allSettled([spawnOne("first"), spawnOne("second")]).then((results) => {
		for (const result of results) if (result.status === "rejected") throw result.reason;
	});
}

const sortedBy = <T>(xs: T[], pick: (x: T) => string) => xs.map(pick).sort();
const expectedIds = (n: number) =>
	Array.from({ length: n }, (_, i) => [`first${i}`, `second${i}`])
		.flat()
		.sort();

it("keeps all 500 concurrent runs.json writes across two Node processes", async ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	await runTwoWriters(dir, "runs", 250);
	expect(sortedBy(listRunRecords({}, dir), (r) => r.runId)).toEqual(expectedIds(250));
	expect(readRunRecord("first0", dir)).toMatchObject({ tainted: true });
	expect(readdirSync(getPiBotsPaths(dir).dataDir).sort()).toEqual(["runs.json"]);
});

it("keeps concurrent items.json and waits.json writes across two processes", async ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	await runTwoWriters(dir, "items-waits", 100);
	const expected = expectedIds(100);
	expect(sortedBy(readItems({}, dir), (i) => i.title)).toEqual(expected);
	expect(sortedBy(readWaits({}, dir), (w) => w.prompt)).toEqual(expected);
	expect(readdirSync(getPiBotsPaths(dir).dataDir).sort()).toEqual(["items.json", "waits.json"]);
});

it("does not replay fn() throwing EEXIST and reclaims dead-PID locks", ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	const lockPath = `${getPiBotsPaths(dir).runsFile}.lock`;
	let invocations = 0;
	expect(() =>
		withFileLockSync(lockPath, () => {
			invocations += 1;
			throw Object.assign(new Error("already exists"), { code: "EEXIST" });
		}),
	).toThrow("already exists");
	expect(invocations).toBe(1);
	expect(existsSync(lockPath)).toBe(false);

	writeFileSync(
		lockPath,
		JSON.stringify({
			token: "dead-token",
			pid: 2147483647,
			host: hostname(),
			createdAt: new Date().toISOString(),
		}),
	);
	expect(withFileLockSync(lockPath, () => "recovered")).toBe("recovered");
	expect(existsSync(lockPath)).toBe(false);
});

it("rejects same-revision and stale-revision overwrites on runs", ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	const base = makeRun(dir);
	upsertRunRecord(base, dir);
	upsertRunRecord({ ...base, task: "clobber-same-rev", revision: 1 }, dir);
	upsertRunRecord({ ...base, task: "clobber-old-rev", revision: 0 }, dir);
	expect(readRunRecord("run-1", dir)).toMatchObject({
		task: "initial",
		revision: 1,
		tainted: true,
		activitySeq: 4,
		generation: 2,
		attemptId: "att-1",
		parkedAt: "2026-12-16T00:00:00.000Z",
		sessionFile: "/tmp/sess-1.jsonl",
	});
	expect(compareAndSetRunRecord("run-1", 0, { ...base, revision: 1 }, dir)).toBe(false);
	expect(compareAndSetRunRecord("run-1", 1, { ...base, task: "advanced", revision: 2 }, dir)).toBe(true);
	expect(readRunRecord("run-1", dir)).toMatchObject({ task: "advanced", revision: 2, tainted: true });
});

it("merges same-revision activitySeq and taint without overwriting business fields", ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	const base: RunRecord = {
		...makeRun(dir, "run-obs"),
		task: "original-task",
		summary: "original-summary",
		activitySeq: 1,
		tainted: undefined,
		taintSources: undefined,
	};
	upsertRunObservation(base, dir);

	upsertRunObservation(
		{
			...base,
			task: "clobbered",
			summary: "clobbered",
			activitySeq: 2,
			tainted: true,
			taintSources: ["read"],
		},
		dir,
	);
	expect(readRunRecord("run-obs", dir)).toMatchObject({
		task: "original-task",
		summary: "original-summary",
		revision: 1,
		activitySeq: 2,
		tainted: true,
		taintSources: ["read"],
	});

	upsertRunObservation(
		{ ...base, task: "clobbered-2", activitySeq: 1, tainted: false, taintSources: ["web"] },
		dir,
	);
	expect(readRunRecord("run-obs", dir)).toMatchObject({
		task: "original-task",
		revision: 1,
		activitySeq: 2,
		tainted: true,
		taintSources: ["read", "web"],
	});
});

it("preserves tainted provenance monotonically across revision advances", ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	const base: RunRecord = {
		...makeRun(dir, "run-taint"),
		tainted: true,
		taintSources: ["read", "web"],
	};
	upsertRunObservation(base, dir);

	expect(
		compareAndSetRunRecord(
			"run-taint",
			1,
			{ ...base, task: "advanced-cas", revision: 2, tainted: false, taintSources: ["pdf"] },
			dir,
		),
	).toBe(true);
	expect(readRunRecord("run-taint", dir)).toMatchObject({
		task: "advanced-cas",
		revision: 2,
		tainted: true,
		taintSources: ["read", "web", "pdf"],
	});

	upsertRunObservation(
		{ ...base, task: "advanced-upsert", revision: 3, tainted: undefined, taintSources: undefined },
		dir,
	);
	expect(readRunRecord("run-taint", dir)).toMatchObject({
		task: "advanced-upsert",
		revision: 3,
		tainted: true,
		taintSources: ["read", "web", "pdf"],
	});

	// First write with tainted: false alongside taintSources must normalize to tainted: true
	upsertRunObservation({ ...makeRun(dir, "run-taint-init"), tainted: false, taintSources: ["pdf"] }, dir);
	expect(readRunRecord("run-taint-init", dir)).toMatchObject({
		tainted: true,
		taintSources: ["pdf"],
	});
});

it("ignores stale same-millisecond activitySeq so activeToolCall and stalledSince never regress", ({
	onTestFinished,
}) => {
	const dir = makeTempDir(onTestFinished);
	const ts = "2026-12-16T12:00:00.000Z";
	const base: RunRecord = {
		...makeRun(dir, "run-seq"),
		activitySeq: 2,
		lastActivityAt: ts,
		activeToolCall: undefined,
		stalledSince: "2026-12-16T12:05:00.000Z",
		tokenUsage: 10,
	};
	upsertRunObservation(base, dir);

	// Stale lower activitySeq with identical timestamp must not revive activeToolCall or clear stalledSince
	upsertRunObservation(
		{
			...base,
			activitySeq: 1,
			lastActivityAt: ts,
			activeToolCall: { toolCallId: "tc-old", toolName: "bash", startedAt: ts },
			stalledSince: undefined,
		},
		dir,
	);
	const afterStale = readRunRecord("run-seq", dir);
	expect(afterStale).toMatchObject({
		activitySeq: 2,
		stalledSince: "2026-12-16T12:05:00.000Z",
	});
	expect(afterStale?.activeToolCall).toBeUndefined();

	// Same-seq tokenUsage update must not clear stalledSince
	upsertRunObservation(
		{ ...base, activitySeq: 2, lastActivityAt: ts, stalledSince: undefined, tokenUsage: 25 },
		dir,
	);
	expect(readRunRecord("run-seq", dir)).toMatchObject({
		activitySeq: 2,
		tokenUsage: 25,
		stalledSince: "2026-12-16T12:05:00.000Z",
	});
});

it("preserves extension fields across handoff and message round-trips", ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	saveHandoff(
		{
			v: 2,
			id: "hoff-1",
			runId: "run-1",
			rootRunId: "run-1",
			botId: "worker",
			isReview: false,
			bundledReview: false,
			verdict: "pass",
			outcome: "succeeded",
			summary: "done",
			evidence: [],
			findings: [],
			droppedWithoutEvidence: 0,
			candidates: [],
			reviewedFiles: [],
			signed: false,
			createdAt: new Date().toISOString(),
			tainted: true,
			attemptId: "att-1",
			generation: 2,
		} as Parameters<typeof saveHandoff>[0],
		dir,
	);
	expect(readHandoff("hoff-1", dir)).toMatchObject({ tainted: true, attemptId: "att-1", generation: 2 });

	saveBotMessage(
		{
			version: 2,
			id: "msg-1",
			kind: "status",
			from: "worker",
			to: "parent",
			summary: "ok",
			createdAt: new Date().toISOString(),
			tainted: true,
		} as Parameters<typeof saveBotMessage>[0],
		dir,
	);
	expect(readBotMessage("msg-1", dir)).toMatchObject({ tainted: true });
});

it("exports and enforces frozen public host write APIs from store and lib", ({ onTestFinished }) => {
	const dir = makeTempDir(onTestFinished);
	expect(libExports.closeOrDeleteItem).toBe(closeOrDeleteItem);
	expect(libExports.cancelArmedWaitsForItem).toBe(cancelArmedWaitsForItem);
	expect(libExports.fireWaitNow).toBe(fireWaitNow);
	expect(closeOrDeleteItem("missing-item", dir)).toEqual({ found: false, item: null });

	const item = openItem({ title: "Task A", doneMeans: "Complete" }, dir);
	const cancelled = closeOrDeleteItem(item.id, dir);
	expect(cancelled.found).toBe(true);
	expect(cancelled.item?.status).toBe("cancelled");
	expect(closeOrDeleteItem(item.id, dir)).toEqual({ found: true, item: null });
	expect(readItem(item.id, dir)).toBeUndefined();

	const w1 = createWait(
		{ botId: "worker", prompt: "p1", itemId: "item-x", eventTopic: "knowledge.changed" },
		dir,
	);
	const w2 = createWait(
		{ botId: "worker", prompt: "p2", itemId: "item-x", eventTopic: "knowledge.changed" },
		dir,
	);
	const wOther = createWait(
		{ botId: "worker", prompt: "p3", itemId: "item-y", eventTopic: "knowledge.changed" },
		dir,
	);
	expect(fireWaitNow("missing-wait", undefined, dir)).toBeNull();
	expect(fireWaitNow(w1.id, undefined, dir)).toMatchObject({
		status: "fired",
		firedReason: "manual-trigger",
	});
	expect(() => fireWaitNow(w1.id, "retry", dir)).toThrow(`wait-not-armed: ${w1.id} is fired`);

	expect(cancelArmedWaitsForItem("item-x", dir)).toEqual([w2.id]);
	expect(readWait(w2.id, dir)?.status).toBe("cancelled");
	expect(readWait(wOther.id, dir)?.status).toBe("armed");
	expect(() => fireWaitNow(w2.id, "late", dir)).toThrow(`wait-not-armed: ${w2.id} is cancelled`);
});
