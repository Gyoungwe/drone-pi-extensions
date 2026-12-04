import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PiBotsStorePaths } from "./types.js";

export function resolveAgentDir(override?: string): string {
	if (override && override.trim().length > 0) return resolve(override);
	const fromEnv = process.env.PI_CODING_AGENT_DIR;
	if (fromEnv && fromEnv.trim().length > 0) return resolve(fromEnv);
	return join(homedir(), ".pi", "agent");
}

export function getPiBotsPaths(agentDirOverride?: string): PiBotsStorePaths {
	const agentDir = resolveAgentDir(agentDirOverride);
	const dataDir = join(agentDir, "pi-bots");
	return {
		agentDir,
		dataDir,
		handoffsDir: join(dataDir, "handoffs"),
		runsFile: join(dataDir, "runs.json"),
		itemsFile: join(dataDir, "items.json"),
		waitsFile: join(dataDir, "waits.json"),
		userAgentsDir: join(agentDir, "agents"),
	};
}

export function projectAgentsDir(cwd: string): string {
	return join(resolve(cwd), ".pi", "agents");
}
