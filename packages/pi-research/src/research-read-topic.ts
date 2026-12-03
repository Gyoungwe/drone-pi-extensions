import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createResearchHost, type ResearchFileEntry, type ResearchHostPort } from "./research-host.js";

/**
 * Read topic for host interfaces (docs/PI-EXTENSION-CONVENTIONS.md §3, §6): research runs of a
 * workspace, read from `<workspace>/.pi/research-workspace.json` and its results root. Only reads.
 */

export const READ_TOPIC = "pi-research:read";
const OPERATIONS = new Set(["runs.list", "runs.status", "runs.detail"]);

/** The request payload (README "Events"). */
export interface ResearchReadRequest {
	v: 1;
	op: "runs.list" | "runs.status" | "runs.detail";
	/** Absolute workspace directory. */
	workspace: string;
	project?: string | null;
	limit?: number;
	runDir?: string | null;
	runId?: string | null;
	reply(result: Promise<unknown>): void;
}

const kindOf = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }) =>
	entry.isFile() ? "file" : entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "other";

/** The local disk as the run adapter's port: a root handle is the absolute directory itself. */
export const localResearchPort: ResearchHostPort = {
	async resolveRoot(path) {
		return { handle: resolve(path) };
	},
	readText: (root, path) => readFile(join(root, path), "utf8"),
	async listFiles(root, path): Promise<ResearchFileEntry[]> {
		const entries = await readdir(join(root, path), { withFileTypes: true });
		return entries.map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
	},
};

function answer(request: ResearchReadRequest) {
	const { operations } = createResearchHost(localResearchPort);
	const base = { workspace: request.workspace, project: request.project ?? undefined, limit: request.limit };
	if (request.op === "runs.list") return operations.listRuns(base);
	if (request.op === "runs.status") return operations.status({ ...base, runDir: request.runDir });
	return operations.detail
		? operations.detail({ ...base, runDir: request.runDir, runId: request.runId })
		: Promise.reject(new Error("research run detail is unavailable"));
}

/** Answers every well-formed v1 request; anything else is left to other listeners. */
export function answerResearchReads(pi: {
	events: { on(channel: string, handler: (data: unknown) => void): unknown };
}) {
	pi.events.on(READ_TOPIC, (data) => {
		const request = data as Partial<ResearchReadRequest> | null;
		if (
			request?.v !== 1 ||
			typeof request.reply !== "function" ||
			!OPERATIONS.has(String(request.op)) ||
			typeof request.workspace !== "string" ||
			!isAbsolute(request.workspace)
		)
			return;
		request.reply(answer(request as ResearchReadRequest));
	});
}
