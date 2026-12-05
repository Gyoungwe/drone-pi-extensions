import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { KernelExecution, KernelLanguage } from "./domain/kernel-types.js";
import { assertLockedRunDirectorySafe } from "./stateful-repl-runner.js";

async function assertNotSymlinkFile(filePath: string): Promise<void> {
	try {
		if ((await lstat(filePath)).isSymbolicLink()) {
			throw new Error(`Refusing to overwrite symlink target: ${filePath}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	await assertNotSymlinkFile(filePath);
	const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
		await rename(tmp, filePath);
	} catch (error) {
		await unlink(tmp).catch(() => undefined);
		throw error;
	}
}

export type ExportableExecutionCell = Pick<
	KernelExecution,
	"id" | "code" | "status" | "startedAt" | "finishedAt"
> & {
	readonly exitCode?: number;
};

export interface ScriptExportInput {
	readonly projectRoot: string;
	readonly runDirectory: string;
	readonly sessionId: string;
	readonly language: KernelLanguage;
	readonly executions: readonly ExportableExecutionCell[];
	readonly exportedAt?: string;
}

export interface ExecutionHistoryEntry {
	readonly index: number;
	readonly id: string;
	readonly status: "succeeded" | "failed" | "blocked";
	readonly includedInScript: boolean;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly exitCode?: number;
	readonly codeSha256: string;
}

export interface ExecutionHistoryDocument {
	readonly v: 1;
	readonly sessionId: string;
	readonly language: KernelLanguage;
	readonly exportedAt: string;
	readonly scriptPath: string;
	readonly scriptSha256: string;
	readonly includedCellCount: number;
	readonly droppedCellCount: number;
	readonly cells: readonly ExecutionHistoryEntry[];
}

export interface ScriptExportResult {
	readonly scriptPath: string;
	readonly relativeScriptPath: string;
	readonly historyPath: string;
	readonly relativeHistoryPath: string;
	readonly scriptSha256: string;
	readonly historySha256: string;
	readonly includedCellCount: number;
	readonly droppedCellCount: number;
	readonly script: string;
	readonly history: ExecutionHistoryDocument;
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Render a deterministic, clean batch script containing only succeeded kernel cells
 * (automatically dropping failed or blocked exploratory cells).
 */
export function renderDeterministicScript(input: {
	readonly sessionId: string;
	readonly language: KernelLanguage;
	readonly executions: readonly ExportableExecutionCell[];
	readonly exportedAt: string;
}): {
	readonly script: string;
	readonly included: readonly ExportableExecutionCell[];
	readonly dropped: readonly ExportableExecutionCell[];
} {
	const included = input.executions.filter(
		(cell) => cell.status === "succeeded" && cell.code.trim().length > 0,
	);
	const dropped = input.executions.filter((cell) => !included.includes(cell));
	const shebang = input.language === "python" ? "#!/usr/bin/env python3" : "#!/usr/bin/env Rscript";
	const header = [
		shebang,
		`# Deterministic pipeline exported from discovery kernel session: ${input.sessionId}`,
		`# Language: ${input.language} | Exported: ${input.exportedAt}`,
		`# Cells included: ${included.length} | Failed/blocked cells omitted: ${dropped.length}`,
		"",
	];
	const body = included.flatMap((cell, idx) => [
		`# --- Cell ${idx + 1} (${cell.id}) ---`,
		cell.code.trimEnd(),
		"",
	]);
	return {
		script: [...header, ...body].join("\n"),
		included,
		dropped,
	};
}

/**
 * Atomically export `runs/<runDir>/pipeline.{py,R}` and `runs/<runDir>/execution-history.json`
 * with SHA-256 digests so downstream `analysis_run` and `evidence_capture` can replay deterministically.
 */
export async function exportDeterministicScript(input: ScriptExportInput): Promise<ScriptExportResult> {
	const lockedDir = await assertLockedRunDirectorySafe(input.projectRoot, input.runDirectory);
	await mkdir(lockedDir, { recursive: true });
	await assertLockedRunDirectorySafe(input.projectRoot, input.runDirectory);
	const exportedAt = input.exportedAt ?? new Date().toISOString();
	const scriptFilename = input.language === "python" ? "pipeline.py" : "pipeline.R";
	const scriptPath = join(lockedDir, scriptFilename);
	const historyPath = join(lockedDir, "execution-history.json");
	const relativeScriptPath = relative(input.projectRoot, scriptPath).replaceAll("\\", "/");
	const relativeHistoryPath = relative(input.projectRoot, historyPath).replaceAll("\\", "/");

	const rendered = renderDeterministicScript({
		sessionId: input.sessionId,
		language: input.language,
		executions: input.executions,
		exportedAt,
	});
	const scriptSha256 = sha256(rendered.script);
	const includedIds = new Set(rendered.included.map((c) => c.id));
	const cells: ExecutionHistoryEntry[] = input.executions.map((cell, index) => ({
		index: index + 1,
		id: cell.id,
		status: cell.status,
		includedInScript: includedIds.has(cell.id),
		startedAt: cell.startedAt,
		finishedAt: cell.finishedAt,
		...(cell.exitCode === undefined ? {} : { exitCode: cell.exitCode }),
		codeSha256: sha256(cell.code),
	}));

	const history: ExecutionHistoryDocument = {
		v: 1,
		sessionId: input.sessionId,
		language: input.language,
		exportedAt,
		scriptPath: relativeScriptPath,
		scriptSha256,
		includedCellCount: rendered.included.length,
		droppedCellCount: rendered.dropped.length,
		cells,
	};

	const historyJson = `${JSON.stringify(history, null, 2)}\n`;
	await atomicWriteText(scriptPath, rendered.script);
	await atomicWriteText(historyPath, historyJson);
	const historySha256 = sha256(historyJson);

	return {
		scriptPath,
		relativeScriptPath,
		historyPath,
		relativeHistoryPath,
		scriptSha256,
		historySha256,
		includedCellCount: rendered.included.length,
		droppedCellCount: rendered.dropped.length,
		script: rendered.script,
		history,
	};
}
