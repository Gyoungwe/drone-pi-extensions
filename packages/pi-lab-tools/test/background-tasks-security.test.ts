import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type BackgroundTaskEvent,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	LAB_TOOLS_TASK_REMOTE_TOPIC,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	type SshHostsRequest,
	type TaskRemoteStartRequest,
} from "../src/contracts.js";
import {
	cancelAllLiveTasksForTests,
	cancelBackgroundTask,
	startBackgroundTask,
} from "../src/tasks/runner.js";
import { isProcessGroupAlive, killProcessGroup } from "../src/tasks/runner-process.js";
import {
	listTaskRecords,
	readTaskOutputPage,
	readTaskRecord,
	taskMetaPath,
	taskOutputPath,
} from "../src/tasks/store-readonly.js";
import { makeTaskCancelTool, makeTaskStartTool } from "../src/tasks/tools.js";
import { makeTaskListTool, makeTaskReadTool } from "../src/tasks/tools-readonly.js";

const testDirs = { agentDir: "", workDir: "" };

beforeEach(() => {
	testDirs.agentDir = mkdtempSync(join(tmpdir(), "pi-lab-tasks-sec-agent-"));
	testDirs.workDir = mkdtempSync(join(tmpdir(), "pi-lab-tasks-sec-work-"));
});

afterEach(async () => {
	await cancelAllLiveTasksForTests();
	rmSync(testDirs.agentDir, { recursive: true, force: true });
	rmSync(testDirs.workDir, { recursive: true, force: true });
});

function makeCtx(cwd = testDirs.workDir, sessionId = "sess-sec-1") {
	return {
		cwd,
		hasUI: false,
		sessionManager: { getSessionId: () => sessionId },
	} as never;
}

it("rejects negative, non-integer, NaN, and control-char parameters in task_read and readTaskOutputPage", async () => {
	const startTool = makeTaskStartTool({ agentDir: testDirs.agentDir });
	const readTool = makeTaskReadTool({ agentDir: testDirs.agentDir });
	const started = await startTool.execute(
		"s1",
		{ title: "Simple echo", command: 'node -e "console.log(\\"hello\\")"' },
		undefined,
		undefined,
		makeCtx(),
	);
	const taskId = started.details.taskId;

	await expect(
		readTool.execute("r-neg", { taskId, cursor: -1 }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/cursor/i);
	await expect(
		readTool.execute("r-float", { taskId, cursor: 1.5 }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/cursor/i);
	await expect(
		readTool.execute("r-nan", { taskId, cursor: Number.NaN }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/cursor/i);
	await expect(
		readTool.execute("r-tail-neg", { taskId, tailBytes: -64 }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/tailBytes/i);
	await expect(
		readTool.execute("r-tail-float", { taskId, tailBytes: 128.5 }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/tailBytes/i);
	await expect(
		readTool.execute("r-tail-nan", { taskId, tailBytes: Number.NaN }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/tailBytes/i);
	await expect(
		readTool.execute("r-ctrl", { taskId: `${taskId}\n\u0000bad` }, undefined, undefined, makeCtx()),
	).rejects.toThrow(/invalid taskId/i);
	for (const badId of [
		"../../etc/hosts",
		"foo/bar",
		"foo\\bar",
		"task\u0000bad",
		"task\u001bbad",
		"a".repeat(81),
	]) {
		expect(() => readTaskOutputPage(badId, {}, testDirs.agentDir)).toThrow(/invalid taskId/i);
	}
});

it("sanitizes JSON-quoted secrets and chunk-split secrets on disk and on task_read", async () => {
	const startTool = makeTaskStartTool({ agentDir: testDirs.agentDir });
	const readTool = makeTaskReadTool({ agentDir: testDirs.agentDir });
	const started = await startTool.execute(
		"s-sec",
		{
			title: "Secret test",
			command: 'node -e "process.stdout.write(\'{\\"api_key\\": \\"supersecret999\\"}\\n\')"',
		},
		undefined,
		undefined,
		makeCtx(),
	);
	const taskId = started.details.taskId;
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const rec = readTaskRecord(taskId, testDirs.agentDir);
		if (rec && rec.status !== "running") break;
		await new Promise((r) => setTimeout(r, 25));
	}
	expect(readTaskRecord(taskId, testDirs.agentDir)?.status).toBe("completed");
	const initialPage = await readTool.execute(
		"r-sec-initial",
		{ taskId, cursor: 0, tailBytes: 512 },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(initialPage.details.output).toContain('"api_key"');
	expect(initialPage.details.output).not.toContain("supersecret999");

	// Also simulate a chunk-split secret landing on disk to verify read-time redaction defense-in-depth.
	writeFileSync(
		taskOutputPath(taskId, testDirs.agentDir),
		[
			'{"api_key": "supersecret999"}',
			'{"DB_PASSWORD":"fixture-password","MY_API_KEY":"sk-test-12345","SMTP_TOKEN":"tok_abc"}',
			'{"passwordPolicy":"strict","tokenCount":42,"maxTokens":4096,"secretCount":0}',
			"ghp_1234567890abcdef",
			"",
		].join("\n"),
		"utf8",
	);

	const page = await readTool.execute(
		"r-sec",
		{ taskId, cursor: 0, tailBytes: 512 },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(page.details.output).not.toContain("supersecret999");
	expect(page.details.output).not.toContain("fixture-password");
	expect(page.details.output).not.toContain("sk-test-12345");
	expect(page.details.output).not.toContain("tok_abc");
	expect(page.details.output).not.toContain("ghp_1234567890abcdef");
	expect(page.details.output).toContain('"passwordPolicy":"strict"');
	expect(page.details.output).toContain('"tokenCount":42');
	expect(page.details.output).toContain('"maxTokens":4096');
	expect(page.details.output).toContain('"secretCount":0');
	expect(page.details.nextCursor).toBe(page.details.totalBytes);
});

it("never signals unsafe pids or tampered meta.json pids in killProcessGroup, isProcessGroupAlive, and cancelBackgroundTask", async () => {
	const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
	try {
		const unsafePids: number[] = [
			0,
			1,
			-1,
			-5,
			Number.NaN,
			1.5,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			0x8000_0000,
			0x1_0000_0001,
			process.pid,
		];
		for (const badPid of unsafePids) {
			killProcessGroup(badPid, "SIGTERM");
			expect(isProcessGroupAlive(badPid)).toBe(false);
		}
		expect(killSpy).not.toHaveBeenCalled();

		// Tampered persisted meta.json records with dangerous PIDs must never trigger process.kill
		const tamperedPids: unknown[] = [1, 0, -1, process.pid, 0x1_0000_0001, 1.5, "1"];
		for (let i = 0; i < tamperedPids.length; i += 1) {
			const tid = `task-tamper-${i}`;
			const metaFile = taskMetaPath(tid, testDirs.agentDir);
			mkdirSync(join(metaFile, ".."), { recursive: true });
			writeFileSync(
				metaFile,
				JSON.stringify({
					v: 1,
					taskId: tid,
					title: "Tampered",
					host: "local",
					command: "echo hi",
					cwd: testDirs.workDir,
					pid: tamperedPids[i],
					status: "running",
					startedAt: new Date().toISOString(),
				}),
				"utf8",
			);
			const res = await cancelBackgroundTask(tid, { agentDir: testDirs.agentDir });
			expect(res.summary.status).toBe("cancelled");
		}
		expect(killSpy).not.toHaveBeenCalled();
	} finally {
		killSpy.mockRestore();
	}
});

it("does not leave ghost running records or started events when remote host validation or policy fails, and enforces fail-closed policy even without ctx", async () => {
	const events: BackgroundTaskEvent[] = [];
	const bus = {
		emit: (topic: string, data: unknown) => {
			if (topic === LAB_TOOLS_TASK_UPDATED_TOPIC) {
				events.push(data as BackgroundTaskEvent);
			} else if (topic === LAB_TOOLS_SSH_HOSTS_TOPIC) {
				const req = data as SshHostsRequest;
				req.reply([{ alias: "cluster-1", displayName: "Cluster 1", kind: "ssh", endpoint: "10.0.0.1" }]);
			}
		},
	};

	await expect(
		startBackgroundTask(
			{ title: "Unknown remote", command: "echo hi", host: "missing-host" },
			{ events: bus, agentDir: testDirs.agentDir },
		),
	).rejects.toThrow(/not registered/i);

	// Must not leave a ghost running record or emit a phantom started event
	expect(listTaskRecords({ status: "all" }, testDirs.agentDir)).toEqual([]);
	expect(events).toEqual([]);

	// Fail-closed remote policy MUST still run when options.ctx is omitted
	await expect(
		startBackgroundTask(
			{ title: "Unapproved remote", command: "echo hi", host: "cluster-1" },
			{ events: bus, agentDir: testDirs.agentDir },
		),
	).rejects.toThrow(/approval required/i);
	expect(listTaskRecords({ status: "all" }, testDirs.agentDir)).toEqual([]);
	expect(events).toEqual([]);
});

it("supports async claim()+reply() on pi-lab-tools:task.remote/v1 and shows remote/subdir tasks in task_list", async () => {
	let remoteCancelled = false;
	const bus = {
		emit: (topic: string, data: unknown) => {
			if (topic !== LAB_TOOLS_TASK_REMOTE_TOPIC) return;
			const req = data as TaskRemoteStartRequest;
			req.claim();
			queueMicrotask(() => {
				req.reply({
					cancel: () => {
						remoteCancelled = true;
					},
					done: new Promise(() => undefined),
				});
			});
		},
	};
	const startTool = makeTaskStartTool({ events: bus, agentDir: testDirs.agentDir });
	const listTool = makeTaskListTool({ agentDir: testDirs.agentDir });
	const cancelTool = makeTaskCancelTool({ events: bus, agentDir: testDirs.agentDir });

	const remote = await startTool.execute(
		"rem-async",
		{ title: "Async remote", command: "echo hi", host: "hpc-async", cwd: "/scratch/job1" },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(remote.details.status).toBe("running");

	const listed = await listTool.execute("list-rem", { status: "running" }, undefined, undefined, makeCtx());
	expect(listed.details.tasks.map((t) => t.taskId)).toContain(remote.details.taskId);

	await cancelTool.execute("can-rem", { taskId: remote.details.taskId }, undefined, undefined, makeCtx());
	expect(remoteCancelled).toBe(true);

	// Local task in a relative subdirectory of ctx.cwd should resolve against ctx.cwd and appear in task_list
	const subDir = join(testDirs.workDir, "sub");
	mkdirSync(subDir, { recursive: true });
	const subTask = await startTool.execute(
		"sub-1",
		{ title: "Subdir task", command: 'node -e "setInterval(() => {}, 1000)"', cwd: "sub" },
		undefined,
		undefined,
		makeCtx(),
	);
	const subRec = readTaskRecord(subTask.details.taskId, testDirs.agentDir);
	expect(subRec?.cwd).toBe(subDir);
	const listedSub = await listTool.execute(
		"list-sub",
		{ status: "running" },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(listedSub.details.tasks.map((t) => t.taskId)).toContain(subTask.details.taskId);
	await cancelBackgroundTask(subTask.details.taskId, { agentDir: testDirs.agentDir });
});

it("escalates SIGTERM to SIGKILL on a SIGTERM-ignoring child and deduplicates concurrent task_cancel calls", async () => {
	const startTool = makeTaskStartTool({ agentDir: testDirs.agentDir });
	const started = await startTool.execute(
		"trap-1",
		{
			title: "Trap SIGTERM",
			command: 'node -e "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)"',
		},
		undefined,
		undefined,
		makeCtx(),
	);
	const rec = readTaskRecord(started.details.taskId, testDirs.agentDir);
	expect(rec?.pid).toBeGreaterThan(1);

	const [first, second] = await Promise.all([
		cancelBackgroundTask(started.details.taskId, { agentDir: testDirs.agentDir }),
		cancelBackgroundTask(started.details.taskId, { agentDir: testDirs.agentDir }),
	]);
	expect(first.summary.status).toBe("cancelled");
	expect(second.summary.status).toBe("cancelled");
	expect([first.alreadyTerminal, second.alreadyTerminal].sort()).toEqual([false, true]);
	expect(isProcessGroupAlive(rec?.pid ?? -1)).toBe(false);
});
