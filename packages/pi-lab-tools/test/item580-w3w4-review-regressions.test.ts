import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { shouldInjectLabToolsGuidance } from "../src/bio/prompt-guidance.js";
import {
	LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	LAB_TOOLS_SSH_UPLOAD_TOPIC,
	MAX_SSH_COMMAND_BYTES,
	MAX_SSH_TRANSFER_BYTES,
	type SshTransferRequest,
	type SshTransferResult,
} from "../src/contracts.js";
import { buildSshArgs } from "../src/ssh.js";
import { makeSshDownloadTool, makeSshUploadTool, validateSshTransferParams } from "../src/ssh-transfer.js";

afterEach(() => {
	vi.useRealTimers();
});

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

it("blocks trailing/leading control chars before trim, whitespace-wrapped local, length bounds, and invalid maxBytes", () => {
	const cases: Array<[unknown, RegExp]> = [
		[null, /must be an object/u],
		[{ host: "hpc\n", localPath: "a.py", remotePath: "/tmp/a.py" }, /host contains control characters/u],
		[{ host: "\r\nhpc", localPath: "a.py", remotePath: "/tmp/a.py" }, /host contains control characters/u],
		[{ host: " local ", localPath: "a.py", remotePath: "/tmp/a.py" }, /host "local" is not allowed/u],
		[{ host: " Local ", localPath: "a.py", remotePath: "/tmp/a.py" }, /host "local" is not allowed/u],
		[{ host: "a".repeat(256), localPath: "a.py", remotePath: "/tmp/a.py" }, /maximum length/u],
		[{ host: "hpc", localPath: "a.py\n", remotePath: "/tmp/a.py" }, /localPath contains control characters/u],
		[{ host: "hpc", localPath: "\ta.py", remotePath: "/tmp/a.py" }, /localPath contains control characters/u],
		[{ host: "hpc", localPath: "a".repeat(4097), remotePath: "/tmp/a.py" }, /maximum length/u],
		[
			{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py\r\n" },
			/remotePath contains control characters/u,
		],
		[
			{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py\t" },
			/remotePath contains control characters/u,
		],
		[{ host: "hpc", localPath: "a.py", remotePath: `/${"a".repeat(4096)}` }, /maximum length/u],
		[{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a\\..\\b" }, /shell metacharacters/u],
		[{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py", maxBytes: Number.NaN }, /positive integer/u],
		[
			{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py", maxBytes: Number.POSITIVE_INFINITY },
			/positive integer/u,
		],
		[{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py", maxBytes: -10 }, /positive integer/u],
		[{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py", maxBytes: 1.5 }, /positive integer/u],
	];
	for (const [params, pattern] of cases) {
		expect(() => validateSshTransferParams("ssh_upload", params as never)).toThrow(pattern);
	}
	expect(
		validateSshTransferParams("ssh_upload", {
			host: "hpc-1",
			localPath: "a.py",
			remotePath: "/tmp/a.py",
			maxBytes: MAX_SSH_TRANSFER_BYTES,
		}),
	).toEqual({
		host: "hpc-1",
		localPath: "a.py",
		remotePath: "/tmp/a.py",
		maxBytes: MAX_SSH_TRANSFER_BYTES,
	});
});

it("cleans up timer & AbortSignal listener on sync listener throw and rejects malformed result", async () => {
	vi.useFakeTimers();
	const throwingBus = makeEventBus();
	throwingBus.on(LAB_TOOLS_SSH_UPLOAD_TOPIC, (raw) => {
		(raw as SshTransferRequest).claim();
		throw new Error("bridge exploded");
	});
	const ac = new AbortController();
	const uploadTool = makeSshUploadTool({ events: throwingBus, timeoutMs: 60_000 });
	await expect(
		uploadTool.execute(
			"t-throw",
			{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py" },
			ac.signal,
			undefined,
			{} as never,
		),
	).rejects.toThrow(/bridge exploded/u);
	expect(vi.getTimerCount()).toBe(0);

	const badBus = makeEventBus();
	badBus.on(LAB_TOOLS_SSH_UPLOAD_TOPIC, (raw) => {
		const req = raw as SshTransferRequest;
		req.claim();
		req.reply(undefined as never);
	});
	await expect(
		makeSshUploadTool({ events: badBus }).execute(
			"t-bad",
			{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py" },
			undefined,
			undefined,
			{} as never,
		),
	).rejects.toThrow(/invalid transfer result/u);
});

it("ignores duplicate reply calls and late claim after abort without leaking timers", async () => {
	vi.useFakeTimers();
	const dupBus = makeEventBus();
	dupBus.on(LAB_TOOLS_SSH_DOWNLOAD_TOPIC, (raw) => {
		const req = raw as SshTransferRequest;
		req.claim();
		const okRes: SshTransferResult = {
			ok: true,
			direction: "download",
			host: "hpc",
			localPath: "/w/out.png",
			remotePath: "~/out.png",
			bytes: 12,
			sha256: "c".repeat(64),
		};
		req.reply(okRes);
		req.reply({ ok: false, code: "transfer_failed", error: "second reply must be ignored" });
	});
	const downTool = makeSshDownloadTool({ events: dupBus, timeoutMs: 60_000 });
	const res = await downTool.execute(
		"t-dup",
		{ host: "hpc", localPath: "out.png", remotePath: "~/out.png" },
		undefined,
		undefined,
		{} as never,
	);
	expect(res.details.bytes).toBe(12);
	expect(vi.getTimerCount()).toBe(0);

	const lateClaimBus = makeEventBus();
	let savedReq: SshTransferRequest | undefined;
	lateClaimBus.on(LAB_TOOLS_SSH_UPLOAD_TOPIC, (raw) => {
		savedReq = raw as SshTransferRequest;
	});
	const ac = new AbortController();
	ac.abort();
	await expect(
		makeSshUploadTool({ events: lateClaimBus, timeoutMs: 60_000 }).execute(
			"t-aborted",
			{ host: "hpc", localPath: "a.py", remotePath: "/tmp/a.py" },
			ac.signal,
			undefined,
			{} as never,
		),
	).rejects.toThrow(/operation aborted/u);
	savedReq?.claim();
	expect(vi.getTimerCount()).toBe(0);
});

it("rejects multi-byte UTF-8 and workdir-prefixed ssh commands that exceed 128 KiB", () => {
	const multiByteOver = "测".repeat(Math.ceil(MAX_SSH_COMMAND_BYTES / 3) + 1);
	expect(multiByteOver.length).toBeLessThan(MAX_SSH_COMMAND_BYTES);
	expect(() => buildSshArgs({ host: "hpc-1", command: multiByteOver })).toThrow(/131072 bytes \(128 KiB\)/u);

	const exact128k = "x".repeat(MAX_SSH_COMMAND_BYTES);
	expect(() => buildSshArgs({ host: "hpc-1", workdir: "/scratch/project", command: exact128k })).toThrow(
		/workdir prefix.*131072 bytes \(128 KiB\).*ssh_upload/u,
	);
});

it("F3-2: evaluates COMPUTE_FILE_EXT_RE in linear time on 100KB spaces/slashes/LaTeX and matches real paths", () => {
	const adversarial = [" ".repeat(100_000), `${"/a".repeat(50_000)}.txt`, "\\alpha".repeat(15_000)];
	for (const prompt of adversarial) {
		const start = performance.now();
		const matched = shouldInjectLabToolsGuidance({ runOn: "auto", prompt });
		const elapsedMs = performance.now() - start;
		expect(matched).toBe(false);
		expect(elapsedMs).toBeLessThan(500);
	}
	const validPaths = [
		"/scratch/run1/train.py",
		"C:\\data\\reads.fastq.gz",
		"(scripts/plot.R);",
		"`pipeline.nf`",
		"results.tsv,",
	];
	for (const prompt of validPaths) {
		expect(shouldInjectLabToolsGuidance({ runOn: "auto", prompt })).toBe(true);
	}
});
