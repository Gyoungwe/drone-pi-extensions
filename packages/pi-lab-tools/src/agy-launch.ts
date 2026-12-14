import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface Profile {
	home: string;
	geminiDir: string;
	appDataDir: string;
}

const allowed = new Set(["PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"]);

export function agyEnvironment(env: NodeJS.ProcessEnv, profile?: Profile): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (
			allowed.has(key) ||
			(key.startsWith("LC_") && !/inspect|key|secret|token|pass(word|wd)|credential/iu.test(key))
		)
			base[key] = value;
	}
	return {
		...base,
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		...(profile
			? {
					HOME: profile.home,
					GEMINI_HOME: profile.geminiDir,
					ANTIGRAVITY_APP_DATA_DIR: profile.appDataDir,
					AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
				}
			: {}),
	};
}
// The CLI only generates text. Never give it the project or native executors.
const agent = `---
name: pi-model
description: Pi inference only
mainAgent: true
subagent: false
inheritMcp: false
excludeDefaultComponents: true
tools: []
---
# Instructions
Answer the Pi transcript. Never execute actions. To request a tool return ONLY
<pi_tool>{"name":"tool_name","arguments":{}}</pi_tool>
using a declared tool. Wait for Pi's tool result before continuing.
Never emit a stray </pi_tool> or discuss <pi_tool> tags outside a tool call.`;

async function writeAgyAgent(cwd: string) {
	const dir = join(cwd, ".agents", "agents", "pi-model");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "agent.md"), agent, { mode: 0o600 });
}

export async function prepareAgy(cwd: string) {
	await writeAgyAgent(cwd);
	return [
		"--agent",
		"pi-model",
		"--settings",
		JSON.stringify({ trustedWorkspaces: [cwd] }),
		"--disable-slash-commands",
		"--mode",
		"auto",
		"--dangerously-skip-permissions",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
	];
}

export async function prepareAgyAcp(cwd: string) {
	await writeAgyAgent(cwd);
	// Isolation is enforced via agyEnvironment() env vars; --app-data-dir/--gemini-dir expect relative names
	// and cause agy acp to exit immediately if given absolute paths.
	return ["acp", "--stdio", "--agent", "pi-model", "--include-default-customizations=false"];
}
