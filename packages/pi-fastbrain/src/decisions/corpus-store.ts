import { appendFile, chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import type {
	DecisionCorpusClearResult,
	DecisionCorpusExportMode,
	DecisionCorpusExportResult,
	DecisionCorpusStats,
} from "../contracts.js";
import { droneDir } from "../storage/drone-dir.js";
import {
	type CorpusEntry,
	type CorpusEntryV1,
	type CorpusEntryV2,
	type CorpusOutcome,
	type CorpusTeacherJudgment,
	parseCorpusJsonl,
	sanitizeCorpusEntry,
} from "./corpus-schema.js";
import { type DecisionQuestionId, isDecisionQuestionId } from "./questions.js";

export type {
	CorpusEngine,
	CorpusEntry,
	CorpusEntryV1,
	CorpusEntryV2,
	CorpusErrorKind,
	CorpusLicenseTier,
	CorpusOutcome,
	CorpusTeacherJudgment,
	TeacherTrigger,
} from "./corpus-schema.js";
export { doubleScrubText, parseCorpusJsonl, TEACHER_RATIONALE_MAX_CHARS } from "./corpus-schema.js";

export const CORPUS_DIR_NAME = "decision-corpus";
const CORPUS_MAX_LINES_PER_QUESTION = 5_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function assertQuestionId(question: string): DecisionQuestionId {
	if (!isDecisionQuestionId(question)) throw new Error(`Invalid decision question id: ${question}`);
	return question;
}

async function ensureSecureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: DIR_MODE });
	await chmod(dir, DIR_MODE);
}

async function writeSecureFile(filePath: string, content: string, secureDir: boolean): Promise<void> {
	if (secureDir) await ensureSecureDir(dirname(filePath));
	await writeFileAtomic(filePath, content, {
		mode: FILE_MODE,
		mkdir: !secureDir,
		exactMode: true,
		windowsRetry: true,
	});
}

async function readQuestionRaw(filePath: string): Promise<string> {
	try {
		return await readFile(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "";
		throw error;
	}
}

async function readQuestionEntries(filePath: string): Promise<CorpusEntry[]> {
	return parseCorpusJsonl(await readQuestionRaw(filePath));
}

async function writeQuestionEntries(
	filePath: string,
	entries: readonly CorpusEntry[],
	maxLines = CORPUS_MAX_LINES_PER_QUESTION,
): Promise<void> {
	const bounded = entries.slice(-maxLines).map(sanitizeCorpusEntry);
	const body = bounded.length > 0 ? `${bounded.map((e) => JSON.stringify(e)).join("\n")}\n` : "";
	await writeSecureFile(filePath, body, true);
}

const hasUntrustedTeacher = (entry: CorpusEntry): boolean =>
	entry.teacher !== null && entry.teacher.licenseTier !== "open-weights";

function filterCleanOpenEntries(entries: readonly CorpusEntry[]): CorpusEntry[] {
	return entries
		.filter((entry) => !hasUntrustedTeacher(entry) || entry.outcome !== null)
		.map((entry) => (hasUntrustedTeacher(entry) ? { ...entry, teacher: null } : entry));
}

export interface DecisionCorpusStore {
	corpusDir(): string;
	filePathFor(question: DecisionQuestionId): string;
	append(entry: CorpusEntryV1): Promise<CorpusEntryV2>;
	patchByTraceId(
		question: DecisionQuestionId,
		traceId: string,
		patch: { teacher?: CorpusTeacherJudgment; outcome?: CorpusOutcome },
	): Promise<boolean>;
	readQuestion(question: DecisionQuestionId): Promise<CorpusEntry[]>;
	getStats(): Promise<DecisionCorpusStats>;
	exportToFile(mode: DecisionCorpusExportMode, destPath: string): Promise<DecisionCorpusExportResult>;
	clear(): Promise<DecisionCorpusClearResult>;
}

async function readAllCorpusEntries(dir: string): Promise<{ entries: CorpusEntry[]; files: string[] }> {
	let names: string[];
	try {
		names = (await readdir(dir))
			.filter((n) => n.endsWith(".jsonl") && isDecisionQuestionId(n.slice(0, -".jsonl".length)))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { entries: [], files: [] };
		throw error;
	}
	const entries: CorpusEntry[] = [];
	const files: string[] = [];
	for (const name of names) {
		const full = join(dir, name);
		files.push(full);
		entries.push(...(await readQuestionEntries(full)));
	}
	return { entries, files };
}

function summarizeCorpusStats(entries: readonly CorpusEntry[]): DecisionCorpusStats {
	const byQuestion: Record<string, number> = {};
	let withTeacher = 0;
	let withOutcome = 0;
	for (const entry of entries) {
		byQuestion[entry.question] = (byQuestion[entry.question] ?? 0) + 1;
		if (entry.teacher) withTeacher += 1;
		if (entry.outcome) withOutcome += 1;
	}
	return { total: entries.length, withTeacher, withOutcome, byQuestion };
}

async function appendEntryToFile(
	file: string,
	entry: CorpusEntryV1,
	maxLines: number,
	lineCounts: Map<string, number>,
): Promise<CorpusEntryV2> {
	const clean = sanitizeCorpusEntry(entry);
	const cached = lineCounts.get(file);
	let existing: CorpusEntry[] | undefined;
	let needsLeadingNewline = false;
	let current = cached;
	if (current === undefined) {
		const raw = await readQuestionRaw(file);
		existing = parseCorpusJsonl(raw);
		current = existing.length;
		needsLeadingNewline = raw.length > 0 && !raw.endsWith("\n");
	}
	if (current + 1 <= maxLines) {
		await ensureSecureDir(dirname(file));
		const line = `${needsLeadingNewline ? "\n" : ""}${JSON.stringify(clean)}\n`;
		await appendFile(file, line, { encoding: "utf8", mode: FILE_MODE });
		if (cached === undefined) await chmod(file, FILE_MODE);
		lineCounts.set(file, current + 1);
		return clean;
	}
	const all = existing ?? (await readQuestionEntries(file));
	all.push(clean);
	await writeQuestionEntries(file, all, maxLines);
	lineCounts.set(file, Math.min(all.length, maxLines));
	return clean;
}

async function patchEntryInFile(
	file: string,
	traceId: string,
	patch: { teacher?: CorpusTeacherJudgment; outcome?: CorpusOutcome },
	maxLines: number,
	lineCounts: Map<string, number>,
): Promise<boolean> {
	const existing = await readQuestionEntries(file);
	const idx = existing.findIndex((item) => item.traceId === traceId);
	const target = idx >= 0 ? existing[idx] : undefined;
	if (!target) return false;
	const mergedOutcome =
		patch.outcome !== undefined
			? target.outcome
				? { ...target.outcome, ...patch.outcome }
				: patch.outcome
			: target.outcome;
	existing[idx] = sanitizeCorpusEntry({
		...target,
		...(patch.teacher !== undefined ? { teacher: patch.teacher } : {}),
		outcome: mergedOutcome,
	});
	await writeQuestionEntries(file, existing, maxLines);
	lineCounts.set(file, Math.min(existing.length, maxLines));
	return true;
}

function createStoreLocker() {
	const queues = new Map<string, Promise<unknown>>();
	let barrier: Promise<unknown> = Promise.resolve();
	const onQuestion = <T>(key: string, work: () => Promise<T>): Promise<T> => {
		const next = Promise.all([barrier, queues.get(key) ?? Promise.resolve()]).then(work, work);
		queues.set(
			key,
			next.catch(() => undefined),
		);
		return next;
	};
	const onAll = <T>(work: () => Promise<T>): Promise<T> => {
		const next = Promise.all([barrier, ...queues.values()]).then(work, work);
		barrier = next.catch(() => undefined);
		return next;
	};
	return { onQuestion, onAll };
}

/** Local 0600 scrubbed JSONL corpus store under `~/.pi/agent/drone/decision-corpus/<question>.jsonl`. */
export function createDecisionCorpusStore(
	agentDir: () => string,
	maxLinesPerQuestion = CORPUS_MAX_LINES_PER_QUESTION,
): DecisionCorpusStore {
	const corpusDir = () => join(droneDir(agentDir()), CORPUS_DIR_NAME);
	const filePathFor = (question: DecisionQuestionId) =>
		join(corpusDir(), `${assertQuestionId(question)}.jsonl`);
	const lock = createStoreLocker();
	const lineCounts = new Map<string, number>();
	return {
		corpusDir,
		filePathFor,
		append: (entry) => {
			const q = assertQuestionId(entry.question);
			return lock.onQuestion(q, () =>
				appendEntryToFile(filePathFor(q), entry, maxLinesPerQuestion, lineCounts),
			);
		},
		patchByTraceId: (question, traceId, patch) => {
			const q = assertQuestionId(question);
			return lock.onQuestion(q, () =>
				patchEntryInFile(filePathFor(q), traceId, patch, maxLinesPerQuestion, lineCounts),
			);
		},
		readQuestion: (question) => {
			const q = assertQuestionId(question);
			return lock.onQuestion(q, () => readQuestionEntries(filePathFor(q)));
		},
		getStats: () =>
			lock.onAll(async () => summarizeCorpusStats((await readAllCorpusEntries(corpusDir())).entries)),
		exportToFile: (mode, destPath) =>
			lock.onAll(async () => {
				const { entries } = await readAllCorpusEntries(corpusDir());
				const selected = mode === "clean-open" ? filterCleanOpenEntries(entries) : entries;
				const body =
					selected.length > 0
						? `${selected.map((entry) => JSON.stringify(sanitizeCorpusEntry(entry))).join("\n")}\n`
						: "";
				await writeSecureFile(destPath, body, false);
				return { canceled: false, path: destPath, count: selected.length, mode };
			}),
		clear: () =>
			lock.onAll(async () => {
				const { entries, files } = await readAllCorpusEntries(corpusDir());
				await Promise.all(files.map((file) => rm(file, { force: true })));
				lineCounts.clear();
				return { cleared: entries.length };
			}),
	};
}
