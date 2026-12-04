import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	type RemotePolicyRequest,
	type SshHostsRequest,
} from "../src/contracts.js";
import {
	buildSshArgs,
	MAX_SSH_OUTPUT_BYTES,
	makeSshTool,
	resolveSshKeyPath,
	type SshRunner,
} from "../src/ssh.js";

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

describe("ssh tool host policy and resolution", () => {
	it("allows execution when host claims remote-policy/v1 and replies allow", async () => {
		const events = makeEventBus();
		events.on(LAB_TOOLS_SSH_HOSTS_TOPIC, (raw) => {
			const req = raw as SshHostsRequest;
			req.claim();
			req.reply([{ alias: "hpc-prod", displayName: "Cluster A", kind: "slurm" }]);
		});
		events.on(LAB_TOOLS_REMOTE_POLICY_TOPIC, (raw) => {
			const req = raw as RemotePolicyRequest;
			expect(req.tool).toBe("ssh");
			expect(req.host).toBe("alice@hpc-prod");
			expect(req.command).toBe("cd '/data/run1' && uname -a");
			req.claim();
			req.reply(Promise.resolve({ action: "allow" }));
		});

		const run = vi.fn<SshRunner>(async () => ({
			stdout: "Linux node01\n",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
		}));
		const tool = makeSshTool({ events, run });
		const result = await tool.execute(
			"call-1",
			{
				host: "Cluster A",
				username: "alice",
				command: "uname -a",
				workdir: "/data/run1",
				timeoutSeconds: 15,
			},
			undefined,
			undefined,
			{ cwd: "/tmp/T777", hasUI: false } as never,
		);

		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[1].timeoutMs).toBe(15_000);
		expect(result.details.destination).toBe("alice@hpc-prod");
		expect(result.details.workdir).toBe("/data/run1");
		expect((result.content[0] as { text: string }).text).toContain("Linux node01");
	});

	it("denies execution when host policy replies deny and never invokes runner", async () => {
		const events = makeEventBus();
		events.on(LAB_TOOLS_REMOTE_POLICY_TOPIC, (raw) => {
			const req = raw as RemotePolicyRequest;
			req.reply({ action: "deny", reason: "blocked by host rule" });
		});
		const run = vi.fn<SshRunner>();
		const tool = makeSshTool({ events, run, hosts: async () => [] });
		await expect(
			tool.execute("call-2", { host: "hpc", command: "ls" }, undefined, undefined, {
				cwd: "/tmp/T777",
				hasUI: true,
				ui: { confirm: async () => true },
			} as never),
		).rejects.toThrow(/blocked by host rule/u);
		expect(run).not.toHaveBeenCalled();
	});
});

describe("ssh tool confirmation fallback, timeout and truncation", () => {
	it("falls back to ctx.ui.confirm when unclaimed and warns on dangerous command patterns", async () => {
		const events = makeEventBus();
		const confirm = vi.fn(async (_title: string, _msg: string) => true);
		const run = vi.fn<SshRunner>(async () => ({
			stdout: "ok",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
		}));
		const tool = makeSshTool({ events, run, hosts: async () => [] });

		// Dangerous command string is only passed to mock confirm/runner, never executed.
		await tool.execute("call-3", { host: "hpc", command: "rm -rf /scratch/old-run" }, undefined, undefined, {
			cwd: "/tmp/T777",
			hasUI: true,
			ui: { confirm },
		} as never);

		expect(confirm).toHaveBeenCalledTimes(1);
		expect(confirm.mock.calls[0]?.[1]).toContain("WARNING");
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("fails closed when unclaimed and user declines confirmation or hasUI is false", async () => {
		const events = makeEventBus();
		const run = vi.fn<SshRunner>();
		const tool = makeSshTool({ events, run, hosts: async () => [] });

		await expect(
			tool.execute("call-4", { host: "hpc", command: "echo hi" }, undefined, undefined, {
				cwd: "/tmp/T777",
				hasUI: false,
			} as never),
		).rejects.toThrow(/user approval required/u);

		await expect(
			tool.execute("call-5", { host: "hpc", command: "echo hi" }, undefined, undefined, {
				cwd: "/tmp/T777",
				hasUI: true,
				ui: { confirm: async () => false },
			} as never),
		).rejects.toThrow(/user approval required/u);

		expect(run).not.toHaveBeenCalled();
	});
});

describe("ssh tool confirmation fallback, timeout and truncation", () => {
	it("reports timeout and truncates output beyond 128 KiB", async () => {
		const big = "x".repeat(MAX_SSH_OUTPUT_BYTES + 2048);
		const run = vi.fn<SshRunner>(async () => ({
			stdout: big,
			stderr: "",
			exitCode: null,
			timedOut: true,
			truncated: false,
		}));
		const tool = makeSshTool({
			policy: () => ({ action: "allow" }),
			hosts: async () => [],
			run,
		});
		const result = await tool.execute(
			"call-6",
			{ host: "hpc", command: "cat big.log", timeoutSeconds: 5 },
			undefined,
			undefined,
			{ cwd: "/tmp/T777", hasUI: false } as never,
		);

		expect(result.details.timedOut).toBe(true);
		expect(result.details.truncated).toBe(true);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("ssh timed out");
		expect(text).toContain("[ssh output truncated at 128 KiB]");
	});
});

describe("ssh option and keyPath symlink hardening", () => {
	it("rejects leading-hyphen username, separates destination with --, and blocks ~/.ssh symlink escape", async () => {
		expect(() => buildSshArgs({ host: "cluster", username: "-Fevil.conf", command: "ls" })).toThrow(
			/invalid username/u,
		);
		const built = buildSshArgs({ host: "cluster", username: "alice", command: "uname -a" });
		const sepIdx = built.args.indexOf("--");
		expect(sepIdx).toBeGreaterThan(-1);
		expect(built.args[sepIdx + 1]).toBe("alice@cluster");
		expect(built.args[sepIdx + 2]).toBe("uname -a");

		await mkdir("/tmp/T777", { recursive: true });
		const root = await mkdtemp(join("/tmp/T777", "ssh-sym-"));
		try {
			const fakeHome = join(root, "home");
			const sshDir = join(fakeHome, ".ssh");
			const outsideSecret = join(root, "outside-key");
			await mkdir(sshDir, { recursive: true });
			await writeFile(outsideSecret, "dummy", "utf8");
			await symlink(outsideSecret, join(sshDir, "escape_key"));
			expect(() => resolveSshKeyPath("~/.ssh/escape_key", fakeHome)).toThrow(/under ~\/\.ssh/u);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
