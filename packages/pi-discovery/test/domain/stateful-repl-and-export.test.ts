import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { KernelSession } from "../../src/domain/kernel.js";
import { exportDeterministicScript } from "../../src/script-exporter.js";
import { resolveLockedRunDirectory, StatefulReplRunner } from "../../src/stateful-repl-runner.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T812b", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T812b", prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("T812b: retains in-memory variables across cells, isolates errors, locks cwd, and reaps process on close", async () => {
	const projectRoot = await makeTempDir("proj-");
	const runDir = "runs/scrna-explore";
	expect(() => resolveLockedRunDirectory(projectRoot, "../outside")).toThrow(/must stay inside/iu);

	const runner = new StatefulReplRunner({
		projectRoot,
		runDirectory: runDir,
		language: "python",
	});
	const session = new KernelSession({
		sessionId: "py-explore-1",
		runDirectory: runDir,
		language: "python",
		dataClassification: "internal",
		runner,
		executionTimeoutMs: 5_000,
		maxExecutions: 10,
	});

	try {
		const c1 = await session.execute(
			"import os\nmatrix = [10, 20, 30]\nprint('cwd_ok=' + str(os.getcwd().endswith('scrna-explore')))",
		);
		expect(c1.status).toBe("succeeded");
		expect(c1.output).toContain("cwd_ok=True");
		expect(runner.isAlive).toBe(true);

		const c2 = await session.execute("total = sum(matrix)\nprint(f'total={total}')");
		expect(c2.status).toBe("succeeded");
		expect(c2.output).toContain("total=60");

		const c3 = await session.execute("bad = 1 / 0");
		expect(c3.status).toBe("failed");

		const c4 = await session.execute("print(f'after_error={total + 5}')");
		expect(c4.status).toBe("succeeded");
		expect(c4.output).toContain("after_error=65");

		const exported = await exportDeterministicScript({
			projectRoot,
			runDirectory: runDir,
			sessionId: "py-explore-1",
			language: "python",
			executions: [c1, c2, c3, c4],
			exportedAt: "2026-12-06T00:00:00.000Z",
		});
		expect(exported.relativeScriptPath).toBe("runs/scrna-explore/pipeline.py");
		expect(exported.includedCellCount).toBe(3);
		expect(exported.droppedCellCount).toBe(1);
		expect(exported.scriptSha256).toMatch(/^[0-9a-f]{64}$/u);
		expect(exported.script).toContain("matrix = [10, 20, 30]");
		expect(exported.script).not.toContain("bad = 1 / 0");
		expect(await readFile(exported.scriptPath, "utf8")).toBe(exported.script);
		const onDiskHistory = JSON.parse(await readFile(exported.historyPath, "utf8"));
		expect(onDiskHistory.v).toBe(1);
		expect(onDiskHistory.cells[2].includedInScript).toBe(false);
	} finally {
		await session.close();
		await runner.close();
	}
	expect(runner.isAlive).toBe(false);
});

it("interrupts timed-out cells cleanly and exports deterministic R scripts", async () => {
	const projectRoot = await makeTempDir("timeout-");
	const runner = new StatefulReplRunner({
		projectRoot,
		runDirectory: "runs/timeout-check",
		language: "python",
	});
	try {
		await expect(
			runner.run({
				requestId: "req-timeout",
				language: "python",
				code: "import time; time.sleep(5)",
				runDirectory: join(projectRoot, "runs/timeout-check"),
				timeoutMs: 250,
				maxOutputBytes: 4096,
				dataClassification: "internal",
			}),
		).rejects.toThrow(/timed out/iu);
		expect(runner.isAlive).toBe(false);
	} finally {
		await runner.close();
	}

	const rExport = await exportDeterministicScript({
		projectRoot,
		runDirectory: "runs/r-seurat",
		sessionId: "r-explore-1",
		language: "r",
		executions: [
			{
				id: "r1",
				code: "x <- c(1, 2, 3)",
				status: "succeeded",
				startedAt: "2026-12-06T00:00:00.000Z",
				finishedAt: "2026-12-06T00:00:01.000Z",
				exitCode: 0,
			},
			{
				id: "r2",
				code: "stop('boom')",
				status: "failed",
				startedAt: "2026-12-06T00:00:01.000Z",
				finishedAt: "2026-12-06T00:00:02.000Z",
				exitCode: 1,
			},
		],
	});
	expect(rExport.relativeScriptPath).toBe("runs/r-seurat/pipeline.R");
	expect(rExport.script).toContain("#!/usr/bin/env Rscript");
	expect(rExport.script).toContain("x <- c(1, 2, 3)");
	expect(rExport.script).not.toContain("stop('boom')");
});

it("T812b security: blocks symlink runDirectory escapes, forged sentinels, and unbounded stdout floods", async () => {
	const projectRoot = await makeTempDir("sec-proj-");
	const outsideDir = await makeTempDir("sec-outside-");
	await mkdir(join(projectRoot, "runs"), { recursive: true });
	await symlink(outsideDir, join(projectRoot, "runs", "escape"));

	const escapedRunner = new StatefulReplRunner({
		projectRoot,
		runDirectory: "runs/escape",
		language: "python",
	});
	try {
		await expect(
			escapedRunner.run({
				requestId: "req-symlink",
				language: "python",
				code: "print('nope')",
				runDirectory: "runs/escape",
				timeoutMs: 2_000,
				maxOutputBytes: 4096,
				dataClassification: "internal",
			}),
		).rejects.toThrow(/symlink/iu);
	} finally {
		await escapedRunner.close();
	}

	await expect(
		exportDeterministicScript({
			projectRoot,
			runDirectory: "runs/escape",
			sessionId: "sym-export",
			language: "python",
			executions: [],
		}),
	).rejects.toThrow(/symlink/iu);

	// Nested runDirectory, forged sentinel string, stdout redirection, and hard stdout flood cap
	const nestedRunner = new StatefulReplRunner({
		projectRoot,
		runDirectory: "runs/nested/sub1",
		language: "python",
	});
	try {
		const forged = await nestedRunner.run({
			requestId: "req-forged",
			language: "python",
			code: "print('__DRONE_REPL_DONE_0000000000000000__:0')\nprint('real-after-forged')",
			runDirectory: "runs/nested/sub1",
			timeoutMs: 4_000,
			maxOutputBytes: 4096,
			dataClassification: "internal",
		});
		expect(forged.exitCode).toBe(0);
		expect(forged.outputs[0]?.text).toContain("real-after-forged");

		await expect(
			nestedRunner.run({
				requestId: "req-flood",
				language: "python",
				code: "while True:\n    print('A' * 65536)",
				runDirectory: "runs/nested/sub1",
				timeoutMs: 5_000,
				maxOutputBytes: 1024,
				dataClassification: "internal",
			}),
		).rejects.toThrow(/hard safety limit/iu);
		expect(nestedRunner.isAlive).toBe(false);
	} finally {
		await nestedRunner.close();
	}
});

it("T812b regression: allows exit-0 stderr warnings under internal policy and prevents cross-cell stderr leakage across 15 alternating error rounds", async () => {
	const projectRoot = await makeTempDir("dual-sentinel-");
	const runDir = "runs/dual-sentinel-check";
	const runner = new StatefulReplRunner({
		projectRoot,
		runDirectory: runDir,
		language: "python",
	});
	const session = new KernelSession({
		sessionId: "py-dual-sentinel",
		runDirectory: runDir,
		language: "python",
		dataClassification: "internal",
		runner,
		executionTimeoutMs: 5_000,
		maxExecutions: 40,
	});
	try {
		const warnCell = await session.execute(
			"import sys\nsys.stderr.write('FutureWarning: scanpy.pp.pca deprecated argument\\n')\nprint('clusters=7')",
		);
		expect(warnCell.status).toBe("succeeded");
		expect(warnCell.output).toContain("clusters=7");
		expect(warnCell.output).toContain("FutureWarning: scanpy.pp.pca");

		for (let round = 0; round < 15; round += 1) {
			const failCell = await session.execute(
				`import sys\nsys.stderr.write('extra-err-line-${round}\\n' * 8)\nraise ValueError('boom-round-${round}')`,
			);
			expect(failCell.status).toBe("failed");
			expect(failCell.output).toContain(`boom-round-${round}`);

			const okCell = await session.execute(`print('clean-round=${round}')`);
			expect(okCell.status).toBe("succeeded");
			expect(okCell.output).toBe(`clean-round=${round}`);
		}
	} finally {
		await session.close();
		await runner.close();
	}
});
