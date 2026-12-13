import { join, resolve } from "node:path";
import { resolvePiAgentDir } from "@gyoungwe/node-runtime/pi-settings";
import type { PiBotsStorePaths } from "./types.js";

export function resolveAgentDir(override?: string): string {
	return resolvePiAgentDir(process.env, override);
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
		messagesFile: join(dataDir, "messages.json"),
		userAgentsDir: join(agentDir, "agents"),
	};
}

export function projectAgentsDir(cwd: string): string {
	return join(resolve(cwd), ".pi", "agents");
}
