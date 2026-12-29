import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BackgroundTaskEvent,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	LAB_TOOLS_TASK_REMOTE_TOPIC,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	type TaskRemoteStartRequest,
} from "../src/contracts.js";
import { cancelAllLiveTasksForTests, startBackgroundTask } from "../src/tasks/runner.js";
import { readTaskRecord, toTaskSummary } from "../src/tasks/store-readonly.js";
import { makeTaskStartTool } from "../src/tasks/tools.js";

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

	it("records executionMode='direct_ssh' and surfaces it in task_start output when remote event is unclaimed", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-lab-tools-ssh-mode-"));
		const binDir = mkdtempSync(join(tmpdir(), "pi-lab-tools-ssh-bin-"));
		tempDirs.push(agentDir, binDir);
		const sshShim = join(binDir, "ssh");
		writeFileSync(sshShim, "#!/bin/sh\necho direct-ssh-ok\n");
		chmodSync(sshShim, 0o755);

		const events = {
			emit(channel: string, data: unknown) {
				if (channel === LAB_TOOLS_SSH_HOSTS_TOPIC) {
					const req = data as { reply?: (hosts: unknown) => void };
					req.reply?.([{ alias: "hpc", endpoint: "hpc.example.invalid", user: "researcher" }]);
				}
			},
		};
		const prevPath = process.env.PATH ?? "";
		process.env.PATH = `${binDir}${delimiter}${prevPath}`;
		try {
			const startTool = makeTaskStartTool({
				events,
				agentDir,
				confirm: async () => true,
			});
			const started = await startTool.execute(
				"c-ssh",
				{ title: "Direct SSH job", command: "echo ok", host: "hpc" },
				undefined,
				undefined,
				{ cwd: agentDir, hasUI: false, sessionManager: { getSessionId: () => "sess-ssh" } } as never,
			);
			expect(started.details.executionMode).toBe("direct_ssh");
			expect(started.content[0]).toMatchObject({ type: "text" });
			expect((started.content[0] as { text: string }).text).toContain("[hpc, direct_ssh]");
			const persisted = readTaskRecord(started.details.taskId, agentDir);
			expect(persisted?.executionMode).toBe("direct_ssh");
		} finally {
			process.env.PATH = prevPath;
		}
	});
});
