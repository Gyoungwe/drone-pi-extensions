import type {
	McpVerifyTarget,
	StudioVerifyDetails,
	StudioVerifyExecRunner,
	StudioVerifyTargetKind,
	VerifyCheckItem,
} from "./contracts.js";
import {
	verifyHookStatic,
	verifyPiExtensionStatic,
	verifySkillStatic,
	verifyWebUiStatic,
} from "./verify-static.js";

export interface StudioVerifyInput {
	targetKind: StudioVerifyTargetKind;
	path?: string;
	mcp?: McpVerifyTarget;
	cwd?: string;
}

export async function runStudioVerify(
	input: StudioVerifyInput,
	execRunner?: StudioVerifyExecRunner,
): Promise<StudioVerifyDetails> {
	const checks: VerifyCheckItem[] = [];
	let target = input.path ?? "";

	if (input.targetKind === "skill") {
		if (!input.path) {
			checks.push({ id: "skill-path", status: "fail", message: "path is required for targetKind=skill" });
		} else {
			checks.push(...(await verifySkillStatic(input.path)));
		}
	} else if (input.targetKind === "pi-extension") {
		if (!input.path) {
			checks.push({
				id: "ext-path",
				status: "fail",
				message: "path is required for targetKind=pi-extension",
			});
		} else {
			checks.push(...(await verifyPiExtensionStatic(input.path)));
			if (checks.every((c) => c.status !== "fail") && execRunner) {
				checks.push(...(await execRunner.runCliLint(input.path, input.cwd)));
			}
		}
	} else if (input.targetKind === "mcp") {
		target = input.mcp?.command ?? "";
		if (!input.mcp) {
			checks.push({
				id: "mcp-config",
				status: "fail",
				message: "mcp object with command is required for targetKind=mcp",
			});
		} else if (!input.mcp.command.trim()) {
			checks.push({ id: "mcp-command", status: "fail", message: "MCP command must be non-empty." });
		} else if (!execRunner) {
			checks.push({
				id: "mcp-initialize",
				status: "fail",
				message: "MCP stdio handshake requires subprocess runner.",
			});
		} else {
			checks.push(...(await execRunner.runMcpHandshake(input.mcp)));
		}
	} else if (input.targetKind === "hook") {
		if (!input.path) {
			checks.push({ id: "hook-path", status: "fail", message: "path is required for targetKind=hook" });
		} else {
			checks.push(...(await verifyHookStatic(input.path)));
		}
	} else if (input.targetKind === "web-ui") {
		if (!input.path) {
			checks.push({ id: "webui-path", status: "fail", message: "path is required for targetKind=web-ui" });
		} else {
			checks.push(...(await verifyWebUiStatic(input.path)));
			if (execRunner) {
				checks.push(await execRunner.runLegacyScan(input.path));
			}
		}
	}

	const ok = checks.length > 0 && checks.every((c) => c.status !== "fail");
	return { v: 1, targetKind: input.targetKind, target, ok, checks };
}

export function formatVerifySummary(details: StudioVerifyDetails): string {
	const header = `studio_verify [${details.targetKind}] ${details.ok ? "PASS" : "FAIL"} (${details.target || "n/a"})`;
	const lines = details.checks.map((c) => `- [${c.status.toUpperCase()}] ${c.id}: ${c.message}`);
	return [header, ...lines].join("\n");
}
