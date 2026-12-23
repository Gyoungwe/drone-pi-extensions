import { describe, expect, it, vi } from "vitest";
import {
	buildLabToolsPromptSection,
	registerBioExtension,
	shouldInjectLabToolsGuidance,
} from "../src/bio/extension.js";
import {
	LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	LAB_TOOLS_SSH_UPLOAD_TOPIC,
	MAX_SSH_COMMAND_BYTES,
	MAX_SSH_TRANSFER_BYTES,
	type SshTransferRequest,
	type SshTransferResult,
} from "../src/contracts.js";
import { buildSshArgs, makeSshTool, type SshRunner } from "../src/ssh.js";
import { makeSshDownloadTool, makeSshUploadTool, validateSshTransferParams } from "../src/ssh-transfer.js";

function makeEventBus() {
	const handlers = new Map<string, ((payload: unknown) => void)[]>();
	return {
		on(topic: string, fn: (payload: unknown) => void) {
			const list = handlers.get(topic) ?? [];
			list.push(fn);
			handlers.set(topic, list);
		},
		emit(topic: string, payload: unknown) {
			for (const fn of handlers.get(topic) ?? []) fn(payload);
		},
	};
}

function makeHookHarness() {
	const hooks = new Map<string, (...args: unknown[]) => unknown>();
	const fakePi = {
		events: { emit: () => undefined, on: () => () => undefined },
		on: (name: string, fn: (...args: unknown[]) => unknown) => {
			hooks.set(name, fn);
		},
		registerCommand: () => undefined,
		appendEntry: () => undefined,
	};
	registerBioExtension(fakePi as never);
	return hooks;
}

describe("Item #580 Wave 3: ssh_upload / ssh_download native transfer bridge", () => {
	it("uploads via eventBus returning bytes + sha256 with zero Base64 in context", async () => {
		const events = makeEventBus();
		const captured: SshTransferRequest[] = [];
		const shaUpload = "a".repeat(64);
		events.on(LAB_TOOLS_SSH_UPLOAD_TOPIC, (raw) => {
			const req = raw as SshTransferRequest;
			captured.push(req);
			req.claim();
			queueMicrotask(() => {
				req.reply({
					ok: true,
					direction: "upload",
					host: "hpc-gpu",
					localPath: "/workspace/scripts/train.py",
					remotePath: "/scratch/run1/train.py",
					bytes: 4096,
					sha256: shaUpload,
				});
			});
		});

		const uploadTool = makeSshUploadTool({ events });
		const ctx = { cwd: "/workspace", sessionManager: { getSessionId: () => "sess-580" } };
		const up = await uploadTool.execute(
			"up-1",
			{
				host: "hpc-gpu",
				localPath: "scripts/train.py",
				remotePath: "/scratch/run1/train.py",
				maxBytes: 1_048_576,
			},
			undefined,
			undefined,
			ctx as never,
		);
		expect(up.details).toEqual({
			v: 1,
			direction: "upload",
			host: "hpc-gpu",
			localPath: "/workspace/scripts/train.py",
			remotePath: "/scratch/run1/train.py",
			bytes: 4096,
			sha256: shaUpload,
		});
		const upText = (up.content[0] as { text: string }).text;
		expect(upText).toContain("4096 bytes");
		expect(upText).toContain(shaUpload);
		expect(upText.toLowerCase()).not.toContain("base64");
		expect(captured[0]).toMatchObject({ v: 1, host: "hpc-gpu", cwd: "/workspace", sessionId: "sess-580" });
	});
});

describe("Item #580 Wave 3: ssh_download native transfer bridge", () => {
	it("downloads via eventBus returning bytes + sha256 with zero Base64 in context", async () => {
		const events = makeEventBus();
		const shaDownload = "b".repeat(64);
		events.on(LAB_TOOLS_SSH_DOWNLOAD_TOPIC, (raw) => {
			const req = raw as SshTransferRequest;
			req.claim();
			req.reply(
				Promise.resolve<SshTransferResult>({
					ok: true,
					direction: "download",
					host: "hpc-gpu",
					localPath: "/workspace/results/volcano.png",
					remotePath: "~/results/volcano.png",
					bytes: 184_320,
					sha256: shaDownload,
				}),
			);
		});

		const downloadTool = makeSshDownloadTool({ events });
		const ctx = { cwd: "/workspace", sessionManager: { getSessionId: () => "sess-580" } };
		const down = await downloadTool.execute(
			"down-1",
			{ host: "hpc-gpu", localPath: "results/volcano.png", remotePath: "~/results/volcano.png" },
			undefined,
			undefined,
			ctx as never,
		);
		expect(down.details).toEqual({
			v: 1,
			direction: "download",
			host: "hpc-gpu",
			localPath: "/workspace/results/volcano.png",
			remotePath: "~/results/volcano.png",
			bytes: 184_320,
			sha256: shaDownload,
		});
		const downText = (down.content[0] as { text: string }).text;
		expect(downText).toContain("184320 bytes");
		expect(downText).toContain(shaDownload);
		expect(downText.toLowerCase()).not.toContain("base64");
	});
});

describe("Item #580 Wave 3: ssh_upload / ssh_download errors and validation", () => {
	it("propagates host rejection error codes cleanly", async () => {
		const events = makeEventBus();
		events.on(LAB_TOOLS_SSH_UPLOAD_TOPIC, (raw) => {
			const req = raw as SshTransferRequest;
			req.claim();
			req.reply({
				ok: false,
				code: "tainted_session",
				error: "uploads are blocked in tainted child sessions",
			});
		});
		events.on(LAB_TOOLS_SSH_DOWNLOAD_TOPIC, (raw) => {
			const req = raw as SshTransferRequest;
			req.claim();
			req.reply({ ok: false, code: "policy_denied", error: "host policy denied download" });
		});

		const uploadTool = makeSshUploadTool({ events });
		const downloadTool = makeSshDownloadTool({ events });
		await expect(
			uploadTool.execute(
				"up-deny",
				{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow(/ssh_upload \[tainted_session\]: uploads are blocked in tainted child sessions/u);
		await expect(
			downloadTool.execute(
				"down-deny",
				{ host: "hpc", localPath: "out.png", remotePath: "~/out.png" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow(/ssh_download \[policy_denied\]: host policy denied download/u);
	});

	it("fails fast when unclaimed in standalone Pi CLI and enforces claim timeout", async () => {
		const uploadTool = makeSshUploadTool({ events: makeEventBus() });
		const start = Date.now();
		await expect(
			uploadTool.execute(
				"up-unclaimed",
				{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow(/no host responder claimed.*scp or rsync/u);
		expect(Date.now() - start).toBeLessThan(1000);

		const hangingEvents = makeEventBus();
		hangingEvents.on(LAB_TOOLS_SSH_DOWNLOAD_TOPIC, (raw) => {
			(raw as SshTransferRequest).claim();
		});
		const downloadTool = makeSshDownloadTool({ events: hangingEvents, timeoutMs: 30 });
		await expect(
			downloadTool.execute(
				"down-timeout",
				{ host: "hpc", localPath: "a.png", remotePath: "/tmp/a.png" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow(/timed out/u);
	});
});

describe("Item #580 Wave 3: ssh transfer parameter boundary validation", () => {
	it("validates host, localPath, remotePath, control chars, shell metacharacters, and maxBytes", () => {
		const invalidCases: Array<[Parameters<typeof validateSshTransferParams>[1], RegExp]> = [
			[{ host: "local", localPath: "a.py", remotePath: "/tmp/a.py" }, /host "local" is not allowed/u],
			[{ host: "LOCAL", localPath: "a.py", remotePath: "/tmp/a.py" }, /host "local" is not allowed/u],
			[{ host: "   ", localPath: "a.py", remotePath: "/tmp/a.py" }, /host must not be empty/u],
			[{ host: "hpc\x00", localPath: "a.py", remotePath: "/tmp/a.py" }, /control characters/u],
			[{ host: "hpc", localPath: "../secret.txt", remotePath: "/tmp/a" }, /\.\./u],
			[
				{ host: "hpc", localPath: "ok.txt", remotePath: "relative/path.txt" },
				/must start with '\/' or '~\/'/u,
			],
			[{ host: "hpc", localPath: "ok.txt", remotePath: "/tmp/../etc/passwd" }, /\.\./u],
			[{ host: "hpc", localPath: "ok.py", remotePath: "/tmp/a.py;rm -rf /" }, /shell metacharacters/u],
			[
				{ host: "hpc", localPath: "ok.py", remotePath: "/tmp/a.py", maxBytes: MAX_SSH_TRANSFER_BYTES + 1 },
				/50 MiB/u,
			],
			[{ host: "hpc", localPath: "ok.py", remotePath: "/tmp/a.py", maxBytes: 0 }, /positive integer/u],
		];
		for (const [params, pattern] of invalidCases) {
			expect(() => validateSshTransferParams("ssh_upload", params)).toThrow(pattern);
		}
	});
});

describe("Item #580 Wave 3: ssh 128 KiB single-command cap", () => {
	it("accepts commands up to 128 KiB (131072 bytes) and rejects payloads over 128 KiB", async () => {
		const cmd64k = `echo ${"a".repeat(64 * 1024)}`;
		const cmd128k = "x".repeat(MAX_SSH_COMMAND_BYTES);
		const cmdOver128k = "x".repeat(MAX_SSH_COMMAND_BYTES + 1);

		expect(buildSshArgs({ host: "hpc-1", command: cmd64k }).remoteCommand).toBe(cmd64k);
		expect(buildSshArgs({ host: "hpc-1", command: cmd128k }).remoteCommand.length).toBe(
			MAX_SSH_COMMAND_BYTES,
		);
		expect(() => buildSshArgs({ host: "hpc-1", command: cmdOver128k })).toThrow(
			/131072 bytes \(128 KiB\).*ssh_upload/u,
		);

		const run = vi.fn<SshRunner>(async () => ({
			stdout: "ok",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
		}));
		const tool = makeSshTool({ policy: () => ({ action: "allow" }), hosts: async () => [], run });
		const res = await tool.execute("ssh-128k", { host: "hpc-1", command: cmd64k }, undefined, undefined, {
			cwd: "/tmp",
			hasUI: false,
		} as never);
		expect(res.details.exitCode).toBe(0);
		expect(run).toHaveBeenCalledTimes(1);
	});
});

describe("Item #580 Wave 4: on-demand <pi-lab-tools> prompt trimming", () => {
	it("skips ~970-char <pi-lab-tools> section on pure literature/conceptual Q&A turns", () => {
		const fullSection = buildLabToolsPromptSection("auto");
		expect(fullSection.length).toBeGreaterThanOrEqual(950);

		const pureQaPrompts = [
			"请解释 CRISPR-Cas9 的分子作用机制，并总结近年来的代表性综述文献。",
			"What are the main hallmarks of cancer according to Hanahan and Weinberg?",
			"帮我润色一下这段关于线粒体代谢重编程的英文论文摘要。",
			"比较 AlphaFold2 与 RoseTTAFold 在蛋白质结构预测思路上的异同。",
		];
		for (const prompt of pureQaPrompts) {
			expect(shouldInjectLabToolsGuidance({ runOn: "auto", prompt, selectedTools: ["read", "grep"] })).toBe(
				false,
			);
			const hooks = makeHookHarness();
			const beforeStart = hooks.get("before_agent_start");
			if (!beforeStart) throw new Error("expected before_agent_start hook");
			const sections: Record<string, string> = {};
			beforeStart({
				type: "before_agent_start",
				messageType: "user",
				prompt,
				systemPrompt: "BASE",
				systemPromptOptions: { sections, selectedTools: ["read", "grep"] },
			});
			expect(sections["pi-lab-tools"]).toBeUndefined();
		}
	});
});

describe("Item #580 Wave 4: compute turn injection and Prompt Cache stability", () => {
	it("injects refined <pi-lab-tools> guidance mentioning ssh_upload/ssh_download and preserves Prompt Cache", () => {
		const hooks = makeHookHarness();
		const beforeStart = hooks.get("before_agent_start");
		const sessionStart = hooks.get("session_start");
		if (!beforeStart || !sessionStart) throw new Error("expected lifecycle hooks");

		const s1: Record<string, string> = {};
		beforeStart({
			type: "before_agent_start",
			messageType: "user",
			prompt: "请总结这篇关于免疫检查点抑制剂的文献核心观点。",
			systemPrompt: "BASE",
			systemPromptOptions: { sections: s1, selectedTools: ["read"] },
		});
		expect(s1["pi-lab-tools"]).toBeUndefined();

		const s2: Record<string, string> = {};
		beforeStart({
			type: "before_agent_start",
			messageType: "user",
			prompt: "把 analyze.py 上传到 GPU 集群并用 Slurm 提交运行，再把结果图下载回来。",
			systemPrompt: "BASE",
			systemPromptOptions: { sections: s2, selectedTools: ["read"] },
		});
		expect(s2["pi-lab-tools"]).toContain("ssh_upload");
		expect(s2["pi-lab-tools"]).toContain("ssh_download");
		expect(s2["pi-lab-tools"]).toContain("Base64");

		const s3: Record<string, string> = {};
		beforeStart({
			type: "before_agent_start",
			messageType: "custom",
			message: { customType: "wakeup", content: "job done" },
			systemPrompt: "BASE",
			systemPromptOptions: { sections: s3, selectedTools: ["read"] },
		});
		expect(s3["pi-lab-tools"]).toBe(s2["pi-lab-tools"]);

		sessionStart({}, { sessionManager: { getBranch: () => [] } });
		const s4: Record<string, string> = {};
		beforeStart({
			type: "before_agent_start",
			messageType: "user",
			prompt: "继续吧",
			systemPrompt: "BASE",
			systemPromptOptions: { sections: s4, selectedTools: ["read", "ssh_upload"] },
		});
		expect(s4["pi-lab-tools"]).toContain("ssh_upload");
	});
});
