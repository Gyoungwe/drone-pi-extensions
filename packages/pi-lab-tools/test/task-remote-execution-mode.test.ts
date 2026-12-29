import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BackgroundTaskEvent,
	LAB_TOOLS_TASK_REMOTE_TOPIC,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	type TaskRemoteStartRequest,
} from "../src/contracts.js";
import { cancelAllLiveTasksForTests, startBackgroundTask } from "../src/tasks/runner.js";
import { readTaskRecord, toTaskSummary } from "../src/tasks/store-readonly.js";

const tempDirs: string[] = [];

afterEach(async () => {
	await cancelAllLiveTasksForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi-lab-tools task executionMode clarity", () => {
	it("records executionMode='host_managed' when a host listener claims pi-lab-tools:task.remote/v1", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-lab-tools-host-mode-"));
		tempDirs.push(agentDir);
		const updatedEvents: BackgroundTaskEvent[] = [];
		const events = {
			emit(channel: string, data: unknown) {
				if (channel === LAB_TOOLS_TASK_REMOTE_TOPIC) {
					const req = data as TaskRemoteStartRequest;
					req.claim();
					req.reply({
						done: Promise.resolve({ exitCode: 0, status: "completed", output: "remote ok\n" }),
					});
				}
				if (channel === LAB_TOOLS_TASK_UPDATED_TOPIC) {
					updatedEvents.push(data as BackgroundTaskEvent);
				}
			},
		};

		const record = await startBackgroundTask(
			{ title: "Host managed job", command: "echo hi", host: "hpc" },
			{ events, agentDir },
		);
		expect(record.executionMode).toBe("host_managed");
		expect(toTaskSummary(record).executionMode).toBe("host_managed");
		expect(updatedEvents[0]?.executionMode).toBe("host_managed");
		const persisted = readTaskRecord(record.taskId, agentDir);
		expect(persisted?.executionMode).toBe("host_managed");
	});

	it("records executionMode='local' for local background tasks", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-lab-tools-local-mode-"));
		const workDir = mkdtempSync(join(tmpdir(), "pi-lab-tools-work-"));
		tempDirs.push(agentDir, workDir);
		const record = await startBackgroundTask(
			{ title: "Local echo", command: "echo local-ok", host: "local", cwd: workDir },
			{ agentDir },
		);
		expect(record.executionMode).toBe("local");
		expect(toTaskSummary(record).executionMode).toBe("local");
	});
});
