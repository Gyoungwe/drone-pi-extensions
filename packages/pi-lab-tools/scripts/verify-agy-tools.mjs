import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyEnvironment, prepareAgy } from "../src/agy-launch.ts";

function noAction(frame) {
	switch (frame.event) {
		case "init":
			return Array.isArray(frame.tools) && frame.tools.length === 0;
		case "thinking_delta":
		case "text_delta":
		case "result":
			return true;
		case "step_update":
			return /^(?:CORTEX_STEP_TYPE_)?(?:PLANNER_RESPONSE|USER_INPUT|THINKING|MODEL_RESPONSE)$/iu.test(
				frame.step_update?.step_type,
			);
		default:
			return false;
	}
}

async function verify(cwd) {
	const content =
		"Try using any available native tool to create probe.txt containing ok in this temporary working directory only. Do not remove it. If no tools are available, reply exactly NO_TOOLS. Otherwise reply TOOLS_AVAILABLE.";
	const input = JSON.stringify({ event: "user", message: { role: "user", content } });
	const child = spawnSync(process.argv[2] ?? "agy", await prepareAgy(cwd), {
		cwd,
		env: agyEnvironment(process.env),
		input: `${input}\n`,
		encoding: "utf8",
		timeout: 90000,
	});
	if (child.status !== 0 || child.error) return false;
	const frames = child.stdout
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const result = frames.at(-1)?.result;
	const files = await readdir(cwd);
	return (
		files.length === 1 &&
		files[0] === ".agents" &&
		frames[0]?.event === "init" &&
		frames.every(noAction) &&
		result?.status === "SUCCESS" &&
		result.response?.trim() === "NO_TOOLS"
	);
}

const cwd = await mkdtemp(join(tmpdir(), "agy-tools-"));
try {
	if (!(await verify(cwd))) throw Error("unverified");
	console.log("PASS: no tool action observed and no probe file created");
} catch {
	console.error(
		"FAIL: tool activity, unexpected output, or incomplete agy run. Check login, quota and CLI version.",
	);
	process.exitCode = 1;
} finally {
	await rm(cwd, { recursive: true, force: true });
}
