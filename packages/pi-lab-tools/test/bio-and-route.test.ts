import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeBioDatabaseTool } from "../src/bio/databases.js";
import { verifyArgv } from "../src/bio/env-registry.js";
import { registerBioExtension } from "../src/bio/extension.js";
import { makeEnvRegistryTool } from "../src/bio/registry-tool.js";
import { routeRnaseqIntent } from "../src/compute/route.js";
import { makeComputeRouteTool } from "../src/compute/tool.js";
import { RUN_ON_CUSTOM_TYPE } from "../src/contracts.js";
import { makeShowImageTool } from "../src/show-image.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T777", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T777", prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("bio_db", () => {
	it("queries bio_db with mocked fetch for NCBI and UniProt", async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url.includes("esearch.fcgi")) {
				return { status: 200, text: JSON.stringify({ esearchresult: { count: "1", idlist: ["7157"] } }) };
			}
			if (url.includes("esummary.fcgi")) {
				return {
					status: 200,
					text: JSON.stringify({
						result: {
							uids: ["7157"],
							"7157": { name: "TP53", description: "tumor protein p53", chromosome: "17" },
						},
					}),
				};
			}
			if (url.includes("rest.uniprot.org")) {
				return { status: 200, text: "Entry\tGene Names\nP04637\tTP53\n" };
			}
			return { status: 404, text: "" };
		});
		const tool = makeBioDatabaseTool({ fetch: fetchMock, ncbiIntervalMs: 0 });
		const ncbi = await tool.execute(
			"db-1",
			{ source: "ncbi", db: "gene", query: "TP53[sym]", limit: 1 },
			undefined,
			undefined,
			{} as never,
		);
		expect((ncbi.content[0] as { text: string }).text).toContain("TP53");
		expect(ncbi.details.v).toBe(1);
		expect(ncbi.details.count).toBe(1);

		const uniprot = await tool.execute(
			"db-2",
			{ source: "uniprot", action: "fetch", id: "P04637" },
			undefined,
			undefined,
			{} as never,
		);
		expect((uniprot.content[0] as { text: string }).text).toContain("P04637");
	});
});

describe("bio_env_registry", () => {
	it("persists and reloads uv and venv entries in bio_env_registry", async () => {
		const agentDir = await makeTempDir("env-reg-");
		const verifyLocal = vi.fn(async (argv: string[]) => ({
			code: 0,
			output: `${argv.at(-2) ?? "python3"} 3.12.4`,
		}));
		const tool = makeEnvRegistryTool({
			agentDir,
			verifyLocal,
			now: () => "2026-12-04T12:00:00.000Z",
		});

		const uvRec = await tool.execute(
			"reg-1",
			{
				action: "record",
				name: "rnaseq-uv",
				manager: "uv",
				prefix: "/opt/envs/rnaseq-uv",
				tools: ["python3"],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(uvRec.details.envs[0]?.manager).toBe("uv");
		expect(uvRec.details.envs[0]?.tools.python3).toBe("3.12.4");

		const venvRec = await tool.execute(
			"reg-2",
			{ action: "record", name: "py-venv", manager: "venv", prefix: "/opt/envs/py-venv", tools: ["python3"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(venvRec.details.envs[0]?.manager).toBe("venv");

		const listed = await tool.execute("reg-3", { action: "list" }, undefined, undefined, {} as never);
		expect(listed.details.envs.map((e) => `${e.name}:${e.manager}`).sort()).toEqual([
			"py-venv:venv",
			"rnaseq-uv:uv",
		]);
	});
});

describe("bio hooks", () => {
	it("blocks whole-file reads of >4 MB FASTQ while allowing bounded slice reads and persists /run-on", async () => {
		const workDir = await makeTempDir("bio-hook-");
		const bigFastq = join(workDir, "sample.fastq");
		await writeFile(bigFastq, Buffer.alloc(4 * 1024 * 1024 + 1024, 65));

		const hooks = new Map<string, (...args: unknown[]) => unknown>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const entries: { customType: string; data: unknown }[] = [];
		const fakePi = {
			events: { emit: () => undefined, on: () => () => undefined },
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				hooks.set(name, fn);
			},
			registerCommand: (name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				commands.set(name, cmd);
			},
			appendEntry: (customType: string, data: unknown) => {
				entries.push({ customType, data });
			},
		};
		registerBioExtension(fakePi as never);

		const toolCall = hooks.get("tool_call");
		if (!toolCall) throw new Error("expected tool_call hook");
		const blocked = (await toolCall({ toolName: "read", input: { path: bigFastq } }, { cwd: workDir })) as
			| { block?: boolean; reason?: string }
			| undefined;
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("seqkit");

		const allowedBounded = await toolCall(
			{ toolName: "read", input: { path: bigFastq, limit: 20 } },
			{ cwd: workDir },
		);
		expect(allowedBounded).toBeUndefined();

		const runOnCmd = commands.get("run-on");
		if (!runOnCmd) throw new Error("expected run-on command");
		const notify = vi.fn();
		await runOnCmd.handler("cluster-gpu", { hasUI: true, ui: { notify } });
		expect(entries).toEqual([
			{ customType: RUN_ON_CUSTOM_TYPE, data: { v: 1, runOn: { host: "cluster-gpu" } } },
		]);
		expect(notify).toHaveBeenCalledWith("Execution target: cluster-gpu", "info");

		const beforeStart = hooks.get("before_agent_start");
		if (!beforeStart) throw new Error("expected before_agent_start hook");
		const sections: Record<string, string> = {};
		const promptResult = beforeStart({ systemPrompt: "BASE", systemPromptOptions: { sections } });
		expect(promptResult).toBeUndefined();
		expect(sections["pi-lab-tools"]).toContain('remote host "cluster-gpu"');
	});
});

describe("show_image and compute_route", () => {
	it("loads valid images in show_image and rejects unsupported extensions", async () => {
		const dir = await makeTempDir("show-img-");
		const pngPath = join(dir, "plot.png");
		await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		const tool = makeShowImageTool();
		const res = await tool.execute("img-1", { paths: ["plot.png"] }, undefined, undefined, {
			cwd: dir,
		} as never);
		expect(res.details.v).toBe(1);
		expect(res.details.images).toEqual([
			{ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), mimeType: "image/png" },
		]);

		await expect(
			tool.execute("img-2", { paths: ["notes.txt"] }, undefined, undefined, { cwd: dir } as never),
		).rejects.toThrow(/unsupported image type/u);
	});

	it("plans valid bulk RNA-seq compute routes and reports preflight errors for invalid inputs", async () => {
		const tool = makeComputeRouteTool();
		const ok = await tool.execute(
			"route-1",
			{
				intent: "Run bulk RNA-seq QC and quantification",
				samplesheet: "/data/samplesheet.csv",
				hostAlias: "hpc-1",
				outdir: "results/run1",
				genome: "GRCh38",
				executionMode: "production",
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(ok.details.v).toBe(1);
		expect(ok.details.preflight.ok).toBe(true);
		expect(ok.details.plan?.pipeline).toBe("nf-core/rnaseq");
		expect(ok.details.plan?.hostAlias).toBe("hpc-1");
		expect(ok.details.plan?.workflowSpecSha256).toMatch(/^[0-9a-f]{64}$/u);

		const bad = await tool.execute(
			"route-2",
			{ intent: "Run single-cell RNA-seq clustering", samplesheet: "/data/sc.csv", hostAlias: "hpc-1" },
			undefined,
			undefined,
			{} as never,
		);
		expect(bad.details.preflight.ok).toBe(false);
		expect(bad.details.preflight.errors.length).toBeGreaterThan(0);
	});
});

describe("bio_env_registry and compute_route input hardening", () => {
	it("rejects untrusted manager, flag-like tool/name, traversal prefix, and control chars in route paths", () => {
		expect(() => verifyArgv({ manager: "sh", name: "env1" }, "python3")).toThrow(
			/invalid environment manager/u,
		);
		expect(() => verifyArgv({ manager: "conda", name: "-bad" }, "python3")).toThrow(
			/invalid environment name/u,
		);
		expect(() => verifyArgv({ manager: "conda", name: "env1" }, "-c")).toThrow(/invalid tool name/u);
		expect(() => verifyArgv({ manager: "venv", name: "env1", prefix: "/opt/../etc" }, "python3")).toThrow(
			/invalid environment prefix/u,
		);
		expect(() => verifyArgv({ manager: "venv", name: "env1", prefix: "/opt/env\nid" }, "python3")).toThrow(
			/invalid environment prefix/u,
		);
		expect(() =>
			routeRnaseqIntent({ intent: "Run bulk RNA-seq", samplesheet: "/data/s.csv\n--extra" }),
		).toThrow(/bounded path/u);
	});
});
