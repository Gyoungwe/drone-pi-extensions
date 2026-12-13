import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type BackgroundTaskEvent,
	LAB_TOOLS_TASK_REMOTE_TOPIC,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	type TaskRemoteStartRequest,
} from "../src/contracts.js";
import { cancelAllLiveTasksForTests } from "../src/tasks/runner.js";
import { readTaskRecord } from "../src/tasks/store-readonly.js";
import { makeTaskCancelTool, makeTaskStartTool } from "../src/tasks/tools.js";
import { makeTaskListTool, makeTaskReadTool } from "../src/tasks/tools-readonly.js";

const testDirs = { agentDir: "", workDir: "" };

beforeEach(() => {
	testDirs.agentDir = mkdtempSync(join(tmpdir(), "pi-lab-tasks-agent-"));
	testDirs.workDir = mkdtempSync(join(tmpdir(), "pi-lab-tasks-work-"));
});

afterEach(async () => {
	await cancelAllLiveTasksForTests();
	rmSync(testDirs.agentDir, { recursive: true, force: true });
	rmSync(testDirs.workDir, { recursive: true, force: true });
});

function makeCtx(cwd = testDirs.workDir, sessionId = "sess-lab-1") {
	return {
		cwd,
		hasUI: false,
		sessionManager: { getSessionId: () => sessionId },
	} as never;
}

async function waitForStatus(taskId: string, expected: string, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rec = readTaskRecord(taskId, testDirs.agentDir);
		if (rec?.status === expected) return;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`Timed out waiting for ${taskId} to reach status ${expected}`);
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function readAllPaginated(
	readTool: ReturnType<typeof makeTaskReadTool>,
	taskId: string,
): Promise<string> {
	const chunks: string[] = [];
	let cursor = 0;
	for (let i = 0; i < 20; i += 1) {
		const page = await readTool.execute(
			`r-${i}`,
			{ taskId, cursor, tailBytes: 128 },
			undefined,
			undefined,
			makeCtx(),
		);
		chunks.push(page.details.output);
		expect(page.details.nextCursor).toBeGreaterThanOrEqual(cursor);
		cursor = page.details.nextCursor;
		if (!page.details.hasMore) break;
	}
	return chunks.join("");
}

it("runs task_start -> task_list(running) -> paginated sanitized task_read -> disappears on completion", async () => {
	const events: BackgroundTaskEvent[] = [];
	const bus = {
		emit: (topic: string, data: unknown) => {
			if (topic === LAB_TOOLS_TASK_UPDATED_TOPIC) events.push(data as BackgroundTaskEvent);
		},
	};
	const startTool = makeTaskStartTool({ events: bus, agentDir: testDirs.agentDir });
	const listTool = makeTaskListTool({ agentDir: testDirs.agentDir });
	const readTool = makeTaskReadTool({ agentDir: testDirs.agentDir });

	const script = [
		'console.log("line1 token=ghp_secret1234567890 ~/.ssh/id_rsa");',
		'for (let i = 0; i < 12; i++) console.log("基因组数据行-" + i + "-" + "A".repeat(32));',
		"setTimeout(() => process.exit(0), 120);",
	].join(" ");
	const started = await startTool.execute(
		"c1",
		{ title: "Compute QC summary", command: `node -e ${JSON.stringify(script)}`, host: "local" },
		undefined,
		undefined,
		makeCtx(),
	);
	const taskId = started.details.taskId;
	expect(started.details).toMatchObject({ status: "running", title: "Compute QC summary" });

	const runningList = await listTool.execute("c2", { status: "running" }, undefined, undefined, makeCtx());
	expect(runningList.details.tasks.map((t) => t.taskId)).toContain(taskId);
	await waitForStatus(taskId, "completed");

	const runningAfter = await listTool.execute("c3", { status: "running" }, undefined, undefined, makeCtx());
	expect(runningAfter.details.tasks.map((t) => t.taskId)).not.toContain(taskId);

	const allAfter = await listTool.execute("c4", { status: "all" }, undefined, undefined, makeCtx());
	expect(allAfter.details.tasks.find((t) => t.taskId === taskId)).toMatchObject({
		status: "completed",
		exitCode: 0,
	});

	const combined = await readAllPaginated(readTool, taskId);
	expect(combined).toContain("基因组数据行-0-");
	expect(combined).toContain("基因组数据行-11-");
	expect(combined).not.toContain("ghp_secret1234567890");
	expect(combined).not.toContain("id_rsa");

	const tail = await readTool.execute("r-tail", { taskId, tailBytes: 128 }, undefined, undefined, makeCtx());
	expect(tail.details.truncated).toBe(true);
	expect(tail.details.output).toContain("基因组数据行-11-");
	expect(events.some((e) => e.kind === "started" && e.taskId === taskId)).toBe(true);
	expect(events.some((e) => e.kind === "completed" && e.taskId === taskId && e.exitCode === 0)).toBe(true);
});

it("isolates task_cancel to task A process group without harming sibling task B and is idempotent", async () => {
	const startTool = makeTaskStartTool({ agentDir: testDirs.agentDir });
	const cancelTool = makeTaskCancelTool({ agentDir: testDirs.agentDir });
	const listTool = makeTaskListTool({ agentDir: testDirs.agentDir });
	const sleepCmd = 'node -e "setInterval(() => {}, 1000)"';
	const taskA = await startTool.execute(
		"a1",
		{ title: "Long job A", command: sleepCmd },
		undefined,
		undefined,
		makeCtx(),
	);
	const taskB = await startTool.execute(
		"b1",
		{ title: "Long job B", command: sleepCmd },
		undefined,
		undefined,
		makeCtx(),
	);
	const recA = readTaskRecord(taskA.details.taskId, testDirs.agentDir);
	const recB = readTaskRecord(taskB.details.taskId, testDirs.agentDir);

	const cancelA = await cancelTool.execute(
		"c-a",
		{ taskId: taskA.details.taskId },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(cancelA.details).toMatchObject({ status: "cancelled", alreadyTerminal: false });
	expect(isPidAlive(recA?.pid ?? -1)).toBe(false);

	const runningMid = await listTool.execute("l-mid", { status: "running" }, undefined, undefined, makeCtx());
	expect(runningMid.details.tasks.map((t) => t.taskId)).toEqual([taskB.details.taskId]);
	expect(isPidAlive(recB?.pid ?? -1)).toBe(true);

	const cancelAAgain = await cancelTool.execute(
		"c-a2",
		{ taskId: taskA.details.taskId },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(cancelAAgain.details).toMatchObject({ alreadyTerminal: true, status: "cancelled" });

	const cancelB = await cancelTool.execute(
		"c-b",
		{ taskId: taskB.details.taskId },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(cancelB.details.status).toBe("cancelled");
	expect(isPidAlive(recB?.pid ?? -1)).toBe(false);
});

it("routes non-local host via remote connector event and rejects sensitive local cwd", async () => {
	let remoteCancelled = false;
	const bus = {
		emit: (topic: string, data: unknown) => {
			if (topic !== LAB_TOOLS_TASK_REMOTE_TOPIC) return;
			const req = data as TaskRemoteStartRequest;
			req.reply({
				cancel: () => {
					remoteCancelled = true;
				},
				done: new Promise(() => undefined),
			});
		},
	};
	const startTool = makeTaskStartTool({ events: bus, agentDir: testDirs.agentDir });
	const cancelTool = makeTaskCancelTool({ events: bus, agentDir: testDirs.agentDir });
	const remote = await startTool.execute(
		"rem-1",
		{ title: "Remote alignment", command: "echo ok", host: "gpu-cluster" },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(remote.details).toMatchObject({ host: "gpu-cluster", status: "running" });

	const cancelled = await cancelTool.execute(
		"rem-cancel",
		{ taskId: remote.details.taskId },
		undefined,
		undefined,
		makeCtx(),
	);
	expect(remoteCancelled).toBe(true);
	expect(cancelled.details.status).toBe("cancelled");

	await expect(
		startTool.execute(
			"sens-1",
			{ title: "Bad cwd", command: "echo nope", cwd: join(homedir(), ".ssh") },
			undefined,
			undefined,
			makeCtx(),
		),
	).rejects.toThrow(/sensitive directory/i);
});
