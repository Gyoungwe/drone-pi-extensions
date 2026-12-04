import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
	LAB_TOOLS_SSH_ACTIVITY_TOPIC,
	type RemotePolicyRequest,
	type SshActivityEvent,
} from "../src/contracts.js";
import { makeSshTool, type SshRunner } from "../src/ssh.js";
import { makeSshProbeTool, recordSshActivity, sshHostsStatePath } from "../src/ssh-activity.js";
import { readFallbackSshHosts } from "../src/ssh-hosts.js";
import {
	parseSshProbeOutput,
	SSH_PROBE_REMOTE_COMMAND,
	sanitizeCommandPreview,
} from "../src/ssh-probe-parse.js";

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

describe("parseSshProbeOutput and sanitizeCommandPreview", () => {
	it("parses Linux CentOS 7 probe output with 144 cores, ~1.5 TiB RAM, and 97% disk", () => {
		const stdout = [
			"OS=Linux",
			"ARCH=x86_64",
			"HOST=bio-hpc-01",
			"PRETTY=CentOS Linux 7 (Core)",
			"CPUS=144",
			"MEM_TOTAL_KB=1610612736",
			"MEM_AVAIL_KB=402653184",
			"DISK_KB=104857600 3145728 97%",
		].join("\n");
		const snapshot = parseSshProbeOutput(stdout, "2026-12-05T00:00:00.000Z");

		expect(snapshot).toEqual({
			platform: "Linux x86_64 (CentOS Linux 7 (Core))",
			os: "Linux",
			arch: "x86_64",
			hostname: "bio-hpc-01",
			cpuCores: 144,
			memoryTotalBytes: 1610612736 * 1024,
			memoryAvailableBytes: 402653184 * 1024,
			diskTotalBytes: 104857600 * 1024,
			diskAvailableBytes: 3145728 * 1024,
			diskUsedPercent: 97,
			probedAt: "2026-12-05T00:00:00.000Z",
		});
	});

	it("parses macOS Darwin arm64 probe output using byte-based memory", () => {
		const stdout = [
			"OS=Darwin",
			"ARCH=arm64",
			"HOST=mac-studio.local",
			"CPUS=16",
			"MEM_TOTAL_B=68719476736",
			"DISK_KB=971350180 412000000 58%",
		].join("\n");
		const snapshot = parseSshProbeOutput(stdout, "2026-12-05T01:00:00.000Z");

		expect(snapshot.platform).toBe("Darwin arm64");
		expect(snapshot.os).toBe("Darwin");
		expect(snapshot.arch).toBe("arm64");
		expect(snapshot.hostname).toBe("mac-studio.local");
		expect(snapshot.cpuCores).toBe(16);
		expect(snapshot.memoryTotalBytes).toBe(68719476736);
		expect(snapshot.diskUsedPercent).toBe(58);
		expect(snapshot.probedAt).toBe("2026-12-05T01:00:00.000Z");
	});

	it("strips newlines, redacts sensitive assignments/headers, and truncates long commands", () => {
		const preview = sanitizeCommandPreview(
			"export API_TOKEN=ghp_supersecret123\nPASSWORD=hunter2 curl -H 'Authorization: Bearer tok_xyz' https://example.com",
		);
		expect(preview).not.toContain("\n");
		expect(preview).not.toContain("ghp_supersecret123");
		expect(preview).not.toContain("hunter2");
		expect(preview).not.toContain("tok_xyz");
		expect(preview).toContain("[REDACTED]");

		const truncated = sanitizeCommandPreview("echo ".concat("a".repeat(240)), 60);
		expect(truncated.length).toBeLessThanOrEqual(60);
		expect(truncated.endsWith("...")).toBe(true);
	});
});

async function withTempLabDirs<T>(
	prefix: string,
	fn: (dirs: { root: string; agentDir: string; home: string }) => Promise<T>,
): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	try {
		return await fn({ root, agentDir: join(root, "agent"), home: join(root, "home") });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function setupActivityHarness(agentDir: string, home: string) {
	await mkdir(join(agentDir, "drone", "compute"), { recursive: true });
	await writeFile(
		join(agentDir, "drone", "compute", "hosts.json"),
		JSON.stringify({ hosts: [{ alias: "hpc-a", displayName: "HPC A", kind: "slurm" }] }),
		"utf8",
	);
	const events = makeEventBus();
	const observed: SshActivityEvent[] = [];
	events.on(LAB_TOOLS_SSH_ACTIVITY_TOPIC, (payload) => observed.push(payload as SshActivityEvent));
	const run = vi
		.fn<SshRunner>()
		.mockResolvedValueOnce({
			stdout: "",
			stderr: "grep no match",
			exitCode: 1,
			timedOut: false,
			truncated: false,
		})
		.mockResolvedValueOnce({
			stdout: "",
			stderr: "Connection refused",
			exitCode: 255,
			timedOut: false,
			truncated: false,
		});
	const tool = makeSshTool({ events, policy: () => ({ action: "allow" }), run, agentDir, home });
	return { observed, tool };
}

describe("ssh activity writeback and readFallbackSshHosts enrichment", () => {
	it("records ssh exec activity, distinguishes exit 1 (healthy) vs 255 (unreachable), and enriches fallback hosts", async () => {
		await withTempLabDirs("pi-lab-ssh-act-", async ({ root, agentDir, home }) => {
			const { observed, tool } = await setupActivityHarness(agentDir, home);
			const ctx = { cwd: root, hasUI: false } as never;

			await tool.execute(
				"c1",
				{ host: "hpc-a", username: "biouser", command: "TOKEN=secret123 grep foo bar.txt", workdir: "/data" },
				undefined,
				undefined,
				ctx,
			);
			expect(observed[0]?.status).toBe("healthy");
			expect(observed[0]?.exitCode).toBe(1);
			expect(observed[0]?.commandPreview).not.toContain("secret123");
			expect(observed[0]?.commandPreview).toContain("[REDACTED]");

			await tool.execute(
				"c2",
				{ host: "10.0.0.99", port: 2222, command: "uptime" },
				undefined,
				undefined,
				ctx,
			);
			expect(observed[1]?.status).toBe("unreachable");
			expect(observed[1]?.exitCode).toBe(255);

			const persisted = JSON.parse(await readFile(sshHostsStatePath({ agentDir, home }), "utf8")) as {
				v: number;
				hosts: Record<string, { status: string; recent: unknown[] }>;
			};
			expect(persisted.v).toBe(1);
			expect(persisted.hosts["hpc-a"]?.status).toBe("healthy");
			expect(persisted.hosts["10.0.0.99"]?.status).toBe("unreachable");

			const hosts = await readFallbackSshHosts({ agentDir, home });
			const hpcA = hosts.find((h) => h.alias === "hpc-a");
			expect(hpcA?.status).toBe("healthy");
			expect(hpcA?.user).toBe("biouser");
			expect(hpcA?.lastActiveAt).toBeTruthy();
			expect(hpcA?.lastCommandPreview).toContain("[REDACTED]");

			const discovered = hosts.find((h) => h.alias === "10.0.0.99");
			expect(discovered?.kind).toBe("ssh-discovered");
			expect(discovered?.status).toBe("unreachable");
			expect(discovered?.port).toBe(2222);
		});
	});
});

describe("ssh activity fallback when state directory is unwritable", () => {
	it("still emits activity event if state directory is unwritable", async () => {
		await withTempLabDirs("pi-lab-ssh-ro-", async ({ root }) => {
			const blockingFile = join(root, "not-a-dir");
			await writeFile(blockingFile, "x", "utf8");
			const events = makeEventBus();
			const observed: SshActivityEvent[] = [];
			events.on(LAB_TOOLS_SSH_ACTIVITY_TOPIC, (payload) => observed.push(payload as SshActivityEvent));

			expect(() =>
				recordSshActivity(
					{
						v: 1,
						alias: "box",
						host: "box",
						port: 22,
						kind: "exec",
						status: "healthy",
						exitCode: 0,
						timedOut: false,
						observedAt: "2026-12-05T02:00:00.000Z",
					},
					{ events, agentDir: blockingFile },
				),
			).not.toThrow();
			expect(observed).toHaveLength(1);
			expect(Object.isFrozen(observed[0])).toBe(true);
		});
	});
});

describe("makeSshProbeTool policy denial", () => {
	it("blocks runner execution when remote policy denies", async () => {
		await withTempLabDirs("pi-lab-ssh-probe-deny-", async ({ root, agentDir, home }) => {
			const denyBus = makeEventBus();
			denyBus.on(LAB_TOOLS_REMOTE_POLICY_TOPIC, (raw) => {
				const req = raw as RemotePolicyRequest;
				expect(req.tool).toBe("ssh");
				req.reply({ action: "deny", reason: "probe blocked" });
			});
			const blockedRunner = vi.fn<SshRunner>();
			const deniedTool = makeSshProbeTool({
				events: denyBus,
				run: blockedRunner,
				agentDir,
				home,
				hosts: async () => [],
			});
			await expect(
				deniedTool.execute("p0", { host: "hpc-a" }, undefined, undefined, {
					cwd: root,
					hasUI: false,
				} as never),
			).rejects.toThrow(/probe blocked/u);
			expect(blockedRunner).not.toHaveBeenCalled();
		});
	});
});

describe("makeSshProbeTool snapshot persistence", () => {
	it("probes via fake runner on allow and persists hardware snapshot", async () => {
		await withTempLabDirs("pi-lab-ssh-probe-allow-", async ({ root, agentDir, home }) => {
			const events = makeEventBus();
			const observed: SshActivityEvent[] = [];
			events.on(LAB_TOOLS_SSH_ACTIVITY_TOPIC, (payload) => observed.push(payload as SshActivityEvent));
			events.on(LAB_TOOLS_REMOTE_POLICY_TOPIC, (raw) => {
				const req = raw as RemotePolicyRequest;
				expect(req.tool).toBe("ssh");
				expect(req.command).toBe(SSH_PROBE_REMOTE_COMMAND);
				req.reply({ action: "allow" });
			});
			const run = vi.fn<SshRunner>(async (args) => {
				expect(args[args.length - 1]).toBe(SSH_PROBE_REMOTE_COMMAND);
				return {
					stdout: [
						"OS=Linux",
						"ARCH=x86_64",
						"HOST=compute-07",
						"PRETTY=CentOS Linux 7 (Core)",
						"CPUS=144",
						"MEM_TOTAL_KB=1610612736",
						"MEM_AVAIL_KB=805306368",
						"DISK_KB=104857600 3145728 97%",
					].join("\n"),
					stderr: "",
					exitCode: 0,
					timedOut: false,
					truncated: false,
				};
			});
			const tool = makeSshProbeTool({ events, run, agentDir, home, hosts: async () => [] });
			const res = await tool.execute("p1", { host: "compute-07", username: "gaoyw" }, undefined, undefined, {
				cwd: root,
				hasUI: false,
			} as never);

			expect(run).toHaveBeenCalledTimes(1);
			expect(res.details.status).toBe("healthy");
			expect(res.details.probe?.cpuCores).toBe(144);
			expect(res.details.probe?.diskUsedPercent).toBe(97);
			expect((res.content[0] as { text: string }).text).toContain("144 cores");
			expect((res.content[0] as { text: string }).text).toContain("97% used");
			expect(observed).toHaveLength(1);
			expect(observed[0]?.kind).toBe("probe");
			expect(observed[0]?.probe?.cpuCores).toBe(144);

			const hosts = await readFallbackSshHosts({ agentDir, home });
			const probed = hosts.find((h) => h.alias === "compute-07");
			expect(probed?.platform).toBe("Linux x86_64 (CentOS Linux 7 (Core))");
			expect(probed?.cpuCores).toBe(144);
			expect(probed?.memoryTotalBytes).toBe(1610612736 * 1024);
			expect(probed?.diskUsedPercent).toBe(97);
		});
	});
});

describe("T790c review counterexamples: redaction and signal exitCode", () => {
	it("redacts URL credentials, curl -u, sshpass -p, X-API-Key, known tokens, and PEM keys", () => {
		const cmd = [
			"git clone https://alice:s3cr3t@github.com/org/repo.git",
			"curl -u bob:myPass -H 'X-API-Key: key_999' -H 'Authorization: Token tok_abc' https://api.example.com",
			"sshpass -p jumpPass ssh hpc",
			"echo ghp_1234567890abcdef sk-proj9999999 -----BEGIN OPENSSH PRIVATE KEY----- AAAA",
		].join(" && ");
		const preview = sanitizeCommandPreview(cmd, 400);
		for (const secret of [
			"s3cr3t",
			"myPass",
			"key_999",
			"tok_abc",
			"jumpPass",
			"ghp_1234567890",
			"sk-proj999",
			"AAAA",
		]) {
			expect(preview).not.toContain(secret);
		}
		expect(preview).toContain("[REDACTED]");
	});

	it("marks signal-killed ssh runs (exitCode=null, timedOut=false) as error rather than healthy", async () => {
		await withTempLabDirs("pi-lab-ssh-null-", async ({ root, agentDir, home }) => {
			const events = makeEventBus();
			const observed: SshActivityEvent[] = [];
			events.on(LAB_TOOLS_SSH_ACTIVITY_TOPIC, (p) => observed.push(p as SshActivityEvent));
			const run = vi.fn<SshRunner>().mockResolvedValueOnce({
				stdout: "",
				stderr: "Terminated",
				exitCode: null,
				timedOut: false,
				truncated: false,
			});
			const tool = makeSshTool({
				events,
				policy: () => ({ action: "allow" }),
				run,
				agentDir,
				home,
				hosts: async () => [],
			});
			await tool.execute("k1", { host: "10.0.0.8", command: "sleep 60" }, undefined, undefined, {
				cwd: root,
				hasUI: false,
			} as never);
			expect(observed[0]?.status).toBe("error");
		});
	});
});

describe("T790c review counterexamples: corrupt state pruning and prototype keys", () => {
	it("survives corrupt entries during >32 host pruning and prototype-named aliases", async () => {
		await withTempLabDirs("pi-lab-ssh-corrupt-", async ({ agentDir, home }) => {
			const statePath = sshHostsStatePath({ agentDir, home });
			await mkdir(join(agentDir, "pi-lab-tools"), { recursive: true });
			const hostsMap: Record<string, unknown> = { bad: null, missingTs: { alias: "old", host: "old" } };
			for (let i = 0; i < 33; i++) {
				hostsMap[`h-${i}`] = {
					alias: `h-${i}`,
					host: `h-${i}`,
					port: 22,
					status: "healthy",
					lastActiveAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
					recent: [],
				};
			}
			await writeFile(statePath, JSON.stringify({ v: 1, hosts: hostsMap }), "utf8");

			recordSshActivity(
				{
					v: 1,
					alias: "constructor",
					host: "10.0.0.5",
					port: 22,
					kind: "exec",
					status: "healthy",
					exitCode: 0,
					timedOut: false,
					observedAt: "2026-12-05T10:00:00.000Z",
				},
				{ agentDir, home },
			);
			const saved = JSON.parse(await readFile(statePath, "utf8")) as { hosts: Record<string, unknown> };
			expect(Object.keys(saved.hosts).length).toBeLessThanOrEqual(32);
			expect(saved.hosts["host:constructor"]).toBeTruthy();
		});
	});
});
