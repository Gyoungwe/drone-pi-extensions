import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { STUDIO_VERIFY_EXEC_TOPIC, type StudioVerifyExecRequest } from "./contracts.js";
import { makeStudioImportTool } from "./tools-write.js";
import { createFullVerifyExecRunner } from "./verify-exec.js";

function attachVerifyExecResponder(pi: ExtensionAPI): void {
	const runner = createFullVerifyExecRunner();
	let unsubscribe: (() => void) | undefined;
	const subscribe = () => {
		unsubscribe?.();
		unsubscribe = pi.events.on(STUDIO_VERIFY_EXEC_TOPIC, (payload: unknown) => {
			const req = payload as StudioVerifyExecRequest | undefined;
			if (req?.v !== 1 || typeof req.reply !== "function") return;
			if (req.kind === "cli-lint") {
				req.reply(runner.runCliLint(req.targetPath, req.cwd));
			} else if (req.kind === "legacy-scan") {
				req.reply(runner.runLegacyScan(req.targetPath));
			} else if (req.kind === "mcp-handshake") {
				req.reply(runner.runMcpHandshake(req.mcp));
			}
		});
	};
	subscribe();
	pi.on("session_start", () => {
		subscribe();
	});
	pi.on("session_shutdown", () => {
		unsubscribe?.();
		unsubscribe = undefined;
	});
}

/**
 * Full entry (`dist/index.mjs`): registers `studio_import` (write/import tool with fail-closed
 * preview + SHA-256 + confirmation gates) and bridges bounded verification subprocesses for
 * `studio_verify`. Read-only tools live in `dist/index.readonly.mjs`.
 */
export default function piStudio(pi: ExtensionAPI): void {
	pi.registerTool(makeStudioImportTool());
	attachVerifyExecResponder(pi);
}
