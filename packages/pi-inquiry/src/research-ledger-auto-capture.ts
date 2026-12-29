import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { SessionLiteratureCache } from "./citation-grounding.js";
import {
	enrichExplicitFinding,
	type TurnCaptureState,
	upsertAutoDraftFinding,
} from "./research-ledger-auto-capture-merge.js";
import { collectTrackedDigests } from "./research-ledger-freshness.js";
import {
	type ExecutionFactStatus,
	isPlainObject,
	RESEARCH_LEDGER_UPDATED_TOPIC,
	type ResearchLedger,
	type TrackedFileRole,
	validateLedgerRelativePath,
} from "./research-ledger-schema.js";
import { mutateResearchLedger } from "./research-ledger-store.js";
import type { TurnExecutionBridge } from "./research-ledger-tool.js";

const DELIVERABLE_KINDS = new Set(["figure", "table", "report", "data"]);
const SCRIPT_EXT_RE = /\.(?:r|py|qmd|ipynb)$/i;
const FIGURE_EXT_RE = /\.(?:png|svg|pdf|jpg|jpeg|tiff|tif)$/i;
const TABLE_EXT_RE = /\.(?:csv|tsv|xlsx|xls|parquet)$/i;
const REPORT_EXT_RE = /\.(?:html|md|docx|qmd)$/i;
const SCIENTIFIC_RUNNER_RE = /\b(?:Rscript|python3?|snakemake|nextflow|quarto|jupyter)\b/;
const STAT_METRIC_RE =
	/(?:p[-_ ]?(?:val|value|adj)\s*[=<>]\s*[0-9.eE-]+|\b(?:FDR|log2FC|AUC|R\^?2)\s*[=<>:]\s*-?[0-9.eE-]+)/gi;
const ANALYSIS_TOOLS = new Set(["analysis_run", "discovery_execute_kernel", "evidence_capture"]);
const SUBAGENT_TOOLS = new Set(["subagent", "bot_report"]);
const PATH_TOKEN_RE =
	/(?:^|[\s"'`(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:R|r|py|qmd|ipynb|csv|tsv|xlsx|png|svg|pdf|html))/g;

const emptyState = (): TurnCaptureState => ({
	hasSignal: false,
	explicitFindingId: null,
	executionStatus: null,
	scripts: new Map(),
	outputs: new Map(),
	metrics: new Set(),
	subagent: null,
});

function classifyPathRole(relPath: string, kind?: string): TrackedFileRole | null {
	if (kind === "figure" || FIGURE_EXT_RE.test(relPath)) return "figure";
	if (kind === "table" || TABLE_EXT_RE.test(relPath)) return "table_output";
	if (kind === "report" || REPORT_EXT_RE.test(relPath)) return "report";
	if (kind === "data") return "input_data";
	return SCRIPT_EXT_RE.test(relPath) ? "script" : null;
}

function safeRelPath(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		return validateLedgerRelativePath(raw, "autoCapturePath");
	} catch {
		return null;
	}
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((item): item is { text: string } => isPlainObject(item) && typeof item.text === "string")
		.map((item) => item.text)
		.join("\n");
}

export function isTrustedProjectWorkspace(cwd: string | undefined, context?: ExtensionToolContext): boolean {
	if (!cwd?.trim()) return false;
	const resolved = resolve(cwd);
	if (resolved === resolve(tmpdir()) || resolved === "/tmp" || resolved === "/private/tmp") return false;
	const trustChecker = (context as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
	return typeof trustChecker === "function" ? trustChecker() === true : true;
}

export class ResearchLedgerAutoCapture implements TurnExecutionBridge {
	private state: TurnCaptureState = emptyState();
	private turnIndex = 0;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly sessionCache: SessionLiteratureCache,
	) {}

	getVerifiedExecutionStatus(scriptPaths?: readonly string[]): ExecutionFactStatus | undefined {
		for (const p of scriptPaths ?? []) {
			const st = this.state.scripts.get(p);
			if (st) return st;
		}
		return this.state.executionStatus ?? undefined;
	}

	markExplicitFindingRecorded(findingId: string): void {
		this.state.explicitFindingId = findingId;
	}

	recordFilesDelivered(payload: unknown): void {
		if (!isPlainObject(payload)) return;
		const files = Array.isArray(payload.files)
			? payload.files
			: Array.isArray(payload.artifacts)
				? payload.artifacts
				: [];
		for (const item of files) {
			const relPath = safeRelPath(
				typeof item === "string" ? item : isPlainObject(item) ? item.path : undefined,
			);
			const kind = isPlainObject(item) && typeof item.kind === "string" ? item.kind : undefined;
			if (!relPath) continue;
			const role = classifyPathRole(relPath, kind);
			if (role && ((kind !== undefined && DELIVERABLE_KINDS.has(kind)) || SCRIPT_EXT_RE.test(relPath))) {
				this.state.outputs.set(relPath, role);
				this.state.hasSignal = true;
			}
		}
	}

	recordBotHandoff(payload: unknown): void {
		if (!isPlainObject(payload)) return;
		const v = payload.scientificVerdict;
		if (v !== "signal_detected" && v !== "no_signal_detected" && v !== "not_tested") return;
		const nc = isPlainObject(payload.nullComparison) ? payload.nullComparison : undefined;
		this.state.subagent = {
			scientificVerdict: v,
			...(typeof nc?.passed === "boolean" ? { nullPassed: nc.passed } : {}),
			...(typeof nc?.permutations === "number" ? { permutations: nc.permutations } : {}),
			...(typeof nc?.empiricalP === "number" ? { empiricalP: nc.empiricalP } : {}),
			...(typeof nc?.independentUnit === "string" ? { independentUnit: nc.independentUnit } : {}),
			...(typeof nc?.method === "string" ? { method: nc.method } : {}),
			...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
		};
		this.recordFilesDelivered({ artifacts: payload.artifacts });
		this.state.hasSignal = true;
	}

	observeToolResult(event: {
		readonly toolName: string;
		readonly isError?: boolean;
		readonly details?: unknown;
		readonly content?: unknown;
		readonly input?: unknown;
	}): void {
		const { toolName, isError, details, content, input } = event;
		if (toolName === "deliver_files" && !isError) {
			this.recordFilesDelivered(details);
			return;
		}
		if (SUBAGENT_TOOLS.has(toolName) && !isError) {
			this.recordBotHandoff(details);
			return;
		}
		if (toolName === "citation_verify" && !isError && this.sessionCache.size > 0) {
			this.state.hasSignal = true;
			return;
		}
		if (toolName === "write" || toolName === "edit") {
			const relPath = safeRelPath(
				isPlainObject(input) ? input.path : isPlainObject(details) ? details.path : undefined,
			);
			const role = relPath ? classifyPathRole(relPath) : null;
			if (relPath && role) this.state.outputs.set(relPath, role);
			return;
		}
		if (toolName !== "bash" && !ANALYSIS_TOOLS.has(toolName)) return;
		const text = extractText(content);
		const cmd = isPlainObject(input) && typeof input.command === "string" ? input.command : "";
		const metrics = text.match(STAT_METRIC_RE) ?? [];
		for (const m of metrics.slice(0, 4)) this.state.metrics.add(m.trim());
		for (const match of `${cmd}\n${text}`.matchAll(PATH_TOKEN_RE)) {
			const rel = safeRelPath(match[1]);
			const role = rel ? classifyPathRole(rel) : null;
			if (rel && role === "script") this.state.scripts.set(rel, isError ? "failed" : "passed");
			else if (rel && role) this.state.outputs.set(rel, role);
		}
		if (isPlainObject(details)) this.recordFilesDelivered(details);
		if (ANALYSIS_TOOLS.has(toolName) || SCIENTIFIC_RUNNER_RE.test(cmd) || metrics.length > 0) {
			this.state.executionStatus = isError ? "failed" : "passed";
			if (metrics.length > 0 || this.state.outputs.size > 0 || ANALYSIS_TOOLS.has(toolName)) {
				this.state.hasSignal = true;
			}
		}
	}

	async flushTurn(cwd: string | undefined, context?: ExtensionToolContext): Promise<ResearchLedger | null> {
		const snap = this.state;
		const turnIdx = this.turnIndex;
		this.state = emptyState();
		this.turnIndex += 1;
		if (!snap.hasSignal || !isTrustedProjectWorkspace(cwd, context)) return null;
		const targetCwd = cwd as string;
		const sessionId = context?.sessionManager?.getSessionId?.() ?? "session";
		const now = new Date().toISOString();
		const paths = [...new Set([...snap.outputs.keys(), ...snap.scripts.keys()])].sort();
		const autoCaptureKey = createHash("sha256")
			.update(`${sessionId}\0${turnIdx}\0${paths.join("|")}`)
			.digest("hex");
		const entries = paths.map((path) => ({ path, role: snap.outputs.get(path) ?? ("script" as const) }));
		const { trackedFiles, fileFreshness } = await collectTrackedDigests(targetCwd, entries, now);
		const normFreshness = fileFreshness === "stale_file" ? "fresh" : fileFreshness;
		try {
			const out = await mutateResearchLedger(targetCwd, (current) =>
				snap.explicitFindingId
					? enrichExplicitFinding(current, snap, trackedFiles, normFreshness, now, sessionId)
					: upsertAutoDraftFinding(
							current,
							snap,
							autoCaptureKey,
							trackedFiles,
							normFreshness,
							now,
							sessionId,
						),
			);
			this.pi.events.emit(RESEARCH_LEDGER_UPDATED_TOPIC, {
				v: 1,
				projectDir: out.ledger.projectDir,
				currentVerdict: out.ledger.currentVerdict,
				updatedAt: out.ledger.auditMeta.updatedAt,
			});
			return out.ledger;
		} catch {
			return null;
		}
	}
}
