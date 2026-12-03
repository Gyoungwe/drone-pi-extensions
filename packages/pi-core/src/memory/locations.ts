import { join } from "node:path";
import { defaultAgentDirectory } from "../settings.js";

export type MemoryLayer = "project" | "global";

/** Where a layer lives. `globalDir` overrides `<agentDir>/pi-core/memory` (setting `pi-core.globalMemoryDir`). */
export interface MemoryLocation {
	layer: MemoryLayer;
	/** The project directory; required for the project layer. */
	projectPath?: string;
	globalDir?: string | null;
}

/** Written into the new directory after every legacy entry was copied and checked. */
export const MIGRATION_MARKER = ".migrated.json";

export function memoryDirs(location: MemoryLocation): { dir: string; legacy: string } {
	if (location.layer === "project") {
		if (!location.projectPath) throw new Error("the project memory layer needs projectPath");
		return {
			dir: join(location.projectPath, ".pi", "pi-core", "memory"),
			legacy: join(location.projectPath, ".pi", "memory"),
		};
	}
	const agentDir = defaultAgentDirectory();
	return {
		dir: location.globalDir ?? join(agentDir, "pi-core", "memory"),
		legacy: join(agentDir, "memory", "global"),
	};
}
