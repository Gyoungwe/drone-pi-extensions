import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
	type EvidenceLoopFailureCode,
	evidenceLoopFailureCandidate,
	type FailureCandidateSink,
	recordFailureCandidate,
} from "./core/failure-candidates.js";
import { branchDepositCount, workspaceLocation } from "./evidence-branch.js";
import { createEvidenceGate } from "./evidence-gate.js";
import {
	citationUri,
	normalize,
	pageRange,
	parseFrontmatter,
	selectReadLines,
	termsFor,
} from "./evidence-loop-parse.js";
import {
	assertAllowedSourcePath,
	currentReads,
	MAX_RESULTS,
	type ReadRange,
	type ReadReceipt,
	type ResearchState,
	readSource,
	resolveSearchRoots,
	type SourceFiles,
	type SourceRecord,
	selectCandidatePaths,
	walkSources,
} from "./evidence-sources.js";
import { registerPdfPageReadTool } from "./pdf-page-render.js";
import type { Context, Tool } from "./research-loop-tool.js";
import { READ_ONLY, versionedResult } from "./tool-meta.js";

/**
 * The evidence tools that only read (the read-only entry). File access is the caller's: this module
 * never touches the disk itself. Read receipts live in this entry's memory, per session; the
 * deposit tool of the full entry finds them again in the session branch (README "Tool results").
 */

const MAX_READ_CHARS = 12_000;

export type Pi = {
	registerTool(tool: Omit<Tool, "executionMode">): void;
	events?: { emit(channel: string, data: unknown): void };
};
type ReportFailure = (code: EvidenceLoopFailureCode, receiptId: string) => Promise<void>;
/** What every evidence tool of one registration shares: per-session receipts, failure reports and file access. */
export type Loop = {
	stateFor(ctx: Context): ResearchState;
	report: ReportFailure;
	files: SourceFiles;
	/** Workspace-relative source directory used when a call names none (`pi-research.sourceDir`). */
	sourceDir(): string;
	/** Read-only global source directories allowed across workspaces (`pi-research.extraSourceDirs`). */
	extraSourceDirs(): readonly string[];
};

export interface EvidenceToolOptions {
	failureCandidateSink?: FailureCandidateSink;
	/** Where sources are read from. */
	files: SourceFiles;
	sourceDir(): string;
	extraSourceDirs?(): readonly string[];
}

export const result = versionedResult;

function sessionKey(ctx: Context): string {
	return String(ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || ctx?.cwd || "default");
}

function publicSource(source: SourceRecord) {
	return {
		source_id: source.id,
		title: source.title,
		uri: source.uri,
		doi: source.doi,
		path: source.relativePath,
		source_root: source.root,
		hash: source.hash,
	};
}

async function indexSources(
	loop: Loop,
	ctx: Context,
	sourceDir: unknown,
	query: string,
	limit: number,
): Promise<SourceRecord[]> {
	const files = loop.files;
	const roots = await resolveSearchRoots(
		files,
		ctx,
		sourceDir,
		() => loop.sourceDir(),
		() => loop.extraSourceDirs(),
	);
	const words = termsFor(query);
	const records: Array<SourceRecord & { _score: number }> = [];

	for (const root of roots) {
		const candidates = selectCandidatePaths(root, await walkSources(files, root), words);
		for (const path of candidates) {
			const source = await readSource(files, root, path).catch(() => null);
			if (!source) continue;
			const haystack = normalize(`${source.title}\n${source.relativePath}\n${source.text}`);
			const score = words.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
			if (!words.length || score > 0) records.push({ ...source, _score: score });
		}
	}
	return records
		.sort((a, b) => b._score - a._score || a.relativePath.localeCompare(b.relativePath))
		.slice(0, limit);
}

function registerSearchTool(pi: Pi, loop: Loop) {
	pi.registerTool({
		name: "research_search_sources",
		label: "Research · search sources",
		description:
			"Search a bounded local source directory and return traceable source identities. Search results are discovery only; read the selected sources before answering.（检索本地科研文献与资料）",
		...READ_ONLY,
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", minLength: 1 },
				source_dir: {
					type: "string",
					description: "Workspace-relative directory of Markdown/text source records.",
				},
				limit: { type: "integer", minimum: 1, maximum: MAX_RESULTS },
			},
			required: ["query"],
		},
		async execute(id, params, _signal, _update, ctx) {
			const query = String(params?.query || "").trim();
			if (!query) throw new Error("query is required");
			const limit = Math.max(1, Math.min(MAX_RESULTS, Number(params?.limit) || 6));
			const state = loop.stateFor(ctx);
			const hits = await indexSources(loop, ctx, params?.source_dir, query, limit);
			state.index.clear();
			for (const source of hits) state.index.set(source.id, source);
			state.searches += 1;
			if (hits.length === 0) await loop.report("zero-local-hits", id);
			return result({
				query,
				search_id: `search-${state.searches}`,
				hits: hits.map(publicSource),
				count: hits.length,
				read_required: true,
				remote_fallback: {
					status: "not-configured",
					message:
						"This package does not invent remote results; add an authorized connector at the host layer.",
				},
			});
		},
	});
}

function readSourceResult(current: SourceRecord, state: ResearchState, range: ReadRange, cwd: string) {
	const previous = state.reads.get(current.id);
	const sameSource = previous?.hash === current.hash;
	const ranges = [...(sameSource ? previous.ranges : []), range].slice(-16);
	state.reads.set(current.id, { ...current, ...range, ranges });
	const hasVisualHint = range.readText.includes("[visual_recommended:");
	return result({
		...publicSource(current),
		...workspaceLocation(cwd, current),
		content: range.readText,
		status: sameSource ? "already-read" : "read",
		...(hasVisualHint
			? {
					visual_hint:
						"Low-text or figure-heavy PDF pages detected; call research_read_pdf_pages with this source_id and specific page numbers (1-4 pages) to inspect visually.",
				}
			: {}),
		read_receipts: ranges.map((item) => ({
			receipt_id: item.receiptId,
			start_line: item.startLine,
			end_line: item.endLine,
		})),
		read_receipt: {
			source_id: current.id,
			hash: current.hash,
			receipt_id: range.receiptId,
			start_line: range.startLine,
			end_line: range.endLine,
			...(range.pageStart ? { page_start: range.pageStart, page_end: range.pageEnd } : {}),
		},
	});
}

function registerReadTool(pi: Pi, loop: Loop) {
	pi.registerTool({
		name: "research_read_source",
		label: "Research · read source",
		description:
			"Read a bounded source returned by research_search_sources and record its hash, excerpt and citation receipt for this session. PDF-derived text may include [[page:N]] markers and [visual_recommended: pages ...] notices; only pages present in this receipt may be cited with #page=N, and you can call research_read_pdf_pages to inspect figures, tables, or scanned pages visually.（阅读本地资料并记录引用回执）",
		...READ_ONLY,
		parameters: {
			type: "object",
			properties: {
				source_id: { type: "string" },
				start_line: { type: "integer", minimum: 1 },
				max_chars: { type: "integer", minimum: 200, maximum: MAX_READ_CHARS },
			},
			required: ["source_id"],
		},
		async execute(id, params, _signal, _update, ctx) {
			const state = loop.stateFor(ctx);
			const source = state.index.get(String(params?.source_id || ""));
			if (!source) throw new Error("source_id must come from the latest research_search_sources result");
			const cwd = resolve(String(ctx?.cwd || process.cwd()));
			const { realRoot, realPath } = await assertAllowedSourcePath(
				loop.files,
				cwd,
				source.root,
				source.path,
				() => loop.extraSourceDirs(),
			);
			const current = await readSource(loop.files, realRoot, realPath).catch(() => null);
			if (!current || current.hash !== source.hash) {
				await loop.report("source-changed-mid-read", id);
				throw new Error("source changed after search; search again before reading");
			}
			const maxChars = Math.max(200, Math.min(MAX_READ_CHARS, Number(params?.max_chars) || 8000));
			const body = parseFrontmatter(current.text).body;
			const lines = selectReadLines(body, params?.start_line ?? 1, maxChars);
			const pages = pageRange(lines.readText);
			return readSourceResult(
				current,
				state,
				{
					receiptId: randomUUID(),
					...lines,
					...(pages ? { pageStart: pages.start, pageEnd: pages.end } : {}),
					readAt: new Date().toISOString(),
				},
				cwd,
			);
		},
	});
}

function registerAnswerTool(pi: Pi, loop: Loop) {
	pi.registerTool({
		name: "research_answer_sources",
		label: "Research · answer with sources",
		description:
			"Return a deterministic evidence packet only after at least two distinct sources were read this session. The host/model must still assess entailment and limitations.（汇总多来源证据包回答问题）",
		...READ_ONLY,
		parameters: {
			type: "object",
			properties: {
				question: { type: "string", minLength: 1 },
				source_ids: { type: "array", items: { type: "string" }, minItems: 2, maxItems: MAX_RESULTS },
			},
			required: ["question"],
		},
		async execute(id, params, _signal, _update, ctx) {
			const state = loop.stateFor(ctx);
			const ids = (Array.isArray(params?.source_ids) ? params.source_ids : [...state.reads.keys()]).map(
				String,
			);
			const cwd = resolve(String(ctx?.cwd || process.cwd()));
			const reads = await currentReads(
				loop.files,
				state,
				[...new Set<string>(ids)],
				() => loop.report("source-changed-mid-read", id),
				cwd,
				() => loop.extraSourceDirs(),
			);
			if (reads.length < 2) {
				await loop.report("insufficient-distinct-sources", id);
				throw new Error("answer requires at least two distinct read sources");
			}
			return answerFromReads(String(params?.question).trim(), reads);
		},
	});
}

function answerFromReads(question: string, reads: readonly ReadReceipt[]) {
	const gate = createEvidenceGate({ scope: "research-source-answer" });
	gate.advance("local_query_recorded", { question });
	gate.advance("sources_inspected", { source_count: reads.length });
	gate.advance("sources_archived", { source_count: reads.length, archive: "session-receipts" });
	gate.advance("claims_bound", { source_ids: reads.map((read) => read.id) });
	gate.advance("answerable", { source_count: reads.length });
	return result({
		question,
		answer: reads
			.map((read) => `${read.title}: ${read.readText.replaceAll(/\s+/g, " ").slice(0, 640)}`)
			.join("\n\n"),
		citations: reads.map((read) => ({
			...publicSource(read),
			uri: citationUri(
				read.uri,
				read.pageStart ? { start: read.pageStart, end: read.pageEnd ?? read.pageStart } : undefined,
			),
			read_hash: read.hash,
			lines: [read.startLine, read.endLine],
			read_receipts: read.ranges.map((item) => ({
				receipt_id: item.receiptId,
				start_line: item.startLine,
				end_line: item.endLine,
				content: item.readText,
			})),
			...(read.pageStart ? { pages: [read.pageStart, read.pageEnd ?? read.pageStart] } : {}),
		})),
		source_count: reads.length,
		evidence_gate: gate.snapshot(),
		limitations: [
			"This is a source packet, not an independent scientific verification or causal conclusion.",
		],
	});
}

function registerStatusTool(pi: Pi, loop: Loop) {
	pi.registerTool({
		name: "research_status",
		label: "Research · evidence status",
		description:
			"Show bounded research source and evidence receipts for the current native Pi session.（查看当前会话资料阅读与证据状态）",
		...READ_ONLY,
		parameters: { type: "object", properties: {} },
		async execute(_id, _params, _signal, _update, ctx) {
			const state = loop.stateFor(ctx);
			return result({
				searches: state.searches,
				reads: state.reads.size,
				deposits: branchDepositCount(ctx),
				answerable: state.reads.size >= 2,
			});
		},
	});
}

/** Read receipts live only in this registration's memory, per session; nothing about them is written. */
export function createLoop({
	failureCandidateSink,
	files,
	sourceDir,
	extraSourceDirs = () => [],
}: EvidenceToolOptions): Loop {
	const stateBySession = new Map<string, ResearchState>();
	return {
		stateFor(ctx) {
			const key = sessionKey(ctx);
			const existing = stateBySession.get(key);
			if (existing) return existing;
			const state: ResearchState = { index: new Map(), reads: new Map(), searches: 0 };
			stateBySession.set(key, state);
			return state;
		},
		async report(code, receiptId) {
			if (failureCandidateSink)
				await recordFailureCandidate(failureCandidateSink, evidenceLoopFailureCandidate(code, receiptId));
		},
		files,
		sourceDir,
		extraSourceDirs,
	};
}

/** Registers search, read, PDF visual page read, answer and status, the read-only entry's evidence tools. */
export function registerEvidenceReadTools(pi: Pi, options: EvidenceToolOptions): void {
	const loop = createLoop(options);
	registerSearchTool(pi, loop);
	registerReadTool(pi, loop);
	registerPdfPageReadTool(pi, loop);
	registerAnswerTool(pi, loop);
	registerStatusTool(pi, loop);
}
