import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import type { SessionLiteratureCache } from "./citation-grounding.js";
import {
	enrichExplicitFinding,
	parseBotSignalPayload,
	type TurnCaptureState,
	upsertAutoDraftFinding,
} from "./research-ledger-auto-capture-merge.js";
import { collectTrackedDigests } from "./research-ledger-freshness.js";
import {
	type ExecutionFactStatus,
	isPlainObject,
	ownProp,
	RESEARCH_LEDGER_UPDATED_TOPIC,
	type ResearchLedger,
	type TrackedFileRole,
	validateLedgerRelativePath,
} from "./research-ledger-schema.js";
import { mutateResearchLedger } from "./research-ledger-store.js";
import type { TurnExecutionBridge } from "./research-ledger-tool.js";

const DELIVERABLE_KINDS = new Set(["figure", "table", "report", "data", "script", "notebook"]);
const SCRIPT_EXT_RE = /\.(?:r|py|qmd|rmd|ipynb)$/i;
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
const MACOS_TEMP_ROOT_RE = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T$/;
const MAX_CAPTURED_FILES = 32;
const MAX_CAPTURED_METRICS = 16;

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

function tryRealpath(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return resolve(dir);
	}
}

function collectSystemTempRoots(): readonly string[] {
	const roots = new Set<string>(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);
	for (const raw of [tmpdir(), process.env.TMPDIR, process.env.TEMP, process.env.TMP]) {
		if (!raw?.trim()) continue;
		const res = resolve(raw);
		roots.add(res);
		roots.add(tryRealpath(res));
	}
	return [...roots];
}

function isExactTempRoot(candidate: string, tempRoots: readonly string[]): boolean {
	return tempRoots.includes(candidate) || MACOS_TEMP_ROOT_RE.test(candidate);
}

function isInsideTempRoot(candidate: string, tempRoots: readonly string[]): boolean {
	if (tempRoots.some((root) => isPathWithin(candidate, root))) return true;
	return /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.test(candidate);
}

export function isTrustedProjectWorkspace(cwd: string | undefined, context?: ExtensionToolContext): boolean {
	if (!cwd?.trim()) return false;
	const trustChecker = (context as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
	const hasExplicitTrust = typeof trustChecker === "function";
	if (hasExplicitTrust && trustChecker() !== true) return false;
	const resolved = resolve(cwd);
	const canonical = tryRealpath(resolved);
	const tempRoots = collectSystemTempRoots();
	if (isExactTempRoot(resolved, tempRoots) || isExactTempRoot(canonical, tempRoots)) return false;
	if (
		!hasExplicitTrust &&
		(isInsideTempRoot(resolved, tempRoots) || isInsideTempRoot(canonical, tempRoots))
	) {
		return false;
	}
	return true;
}

function extractInputScriptPaths(input: unknown): readonly string[] {
	if (!isPlainObject(input)) return [];
	const out: string[] = [];
	const cmd = ownProp(input, "command");
	if (typeof cmd === "string") {
		for (const match of cmd.matchAll(PATH_TOKEN_RE)) {
			const rel = safeRelPath(match[1]);
			if (rel && classifyPathRole(rel) === "script") out.push(rel);
		}
	}
	for (const key of ["scriptPath", "path"]) {
		const rel = safeRelPath(ownProp(input, key));
		if (rel && classifyPathRole(rel) === "script") out.push(rel);
	}
	const list = ownProp(input, "scriptPaths");
	if (Array.isArray(list)) {
		for (const item of list) {
			const rel = safeRelPath(item);
			if (rel && classifyPathRole(rel) === "script") out.push(rel);
		}
	}
	return out;
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
	if (map.has(key) || map.size < limit) map.set(key, value);
}

export class ResearchLedgerAutoCapture implements TurnExecutionBridge {
	private state: TurnCaptureState = emptyState();
	private turnIndex = 0;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly sessionCache: SessionLiteratureCache,
	) {}

	reset(): void {
		this.state = emptyState();
		this.turnIndex = 0;
	}

	getVerifiedExecutionStatus(scriptPaths?: readonly string[]): ExecutionFactStatus | undefined {
		if (!scriptPaths || scriptPaths.length === 0) return undefined;
		let sawPassed = false;
		for (const p of scriptPaths) {
			const st = this.state.scripts.get(p);
			if (st === "failed") return "failed";
			if (st === "passed") sawPassed = true;
		}
		return sawPassed ? "passed" : undefined;
	}

	markExplicitFindingRecorded(findingId: string): void {
		this.state.explicitFindingId = findingId;
	}

	recordFilesDelivered(payload: unknown): void {
		if (!isPlainObject(payload)) return;
		const rawFiles = ownProp(payload, "files");
		const rawArtifacts = ownProp(payload, "artifacts");
		const files = Array.isArray(rawFiles) ? rawFiles : Array.isArray(rawArtifacts) ? rawArtifacts : [];
		for (const item of files) {
			const rawPath =
				typeof item === "string"
					? item
					: isPlainObject(item)
						? (ownProp(item, "relativePath") ?? ownProp(item, "path"))
						: undefined;
			const relPath = safeRelPath(rawPath);
			const rawKind = isPlainObject(item) ? ownProp(item, "kind") : undefined;
			const kind = typeof rawKind === "string" ? rawKind : undefined;
			if (!relPath) continue;
			const role = classifyPathRole(relPath, kind);
			const allowedKind = kind === undefined || DELIVERABLE_KINDS.has(kind) || SCRIPT_EXT_RE.test(relPath);
			if (role && allowedKind) {
				boundedSet(this.state.outputs, relPath, role, MAX_CAPTURED_FILES);
				this.state.hasSignal = true;
			}
		}
	}

	recordBotReceipt(payload: unknown): void {
		if (!isPlainObject(payload) || ownProp(payload, "v") !== 2) return;
		const parsed = parseBotSignalPayload(payload, true);
		if (!parsed) return;
		this.state.subagent = parsed.signal;
		this.recordFilesDelivered({ artifacts: parsed.artifacts });
		this.state.hasSignal = true;
	}

	recordBotHandoff(payload: unknown): void {
		if (!isPlainObject(payload)) return;
		const parsed = parseBotSignalPayload(payload, false);
		if (!parsed) return;
		this.state.subagent = parsed.signal;
		this.recordFilesDelivered({ artifacts: parsed.artifacts });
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
			if (relPath && (role === "figure" || role === "table_output")) {
				boundedSet(this.state.outputs, relPath, role, MAX_CAPTURED_FILES);
			}
			return;
		}
		if (toolName !== "bash" && !ANALYSIS_TOOLS.has(toolName)) return;
		const text = extractText(content);
		const rawCmd = isPlainObject(input) ? ownProp(input, "command") : undefined;
		const cmd = typeof rawCmd === "string" ? rawCmd : "";
		const metrics = text.match(STAT_METRIC_RE) ?? [];
		for (const m of metrics.slice(0, 4)) {
			if (this.state.metrics.size < MAX_CAPTURED_METRICS) this.state.metrics.add(m.trim());
		}
		for (const scriptRel of extractInputScriptPaths(input)) {
			const prev = this.state.scripts.get(scriptRel);
			const next: ExecutionFactStatus = isError || prev === "failed" ? "failed" : "passed";
			boundedSet(this.state.scripts, scriptRel, next, MAX_CAPTURED_FILES);
		}
		for (const match of `${cmd}\n${text}`.matchAll(PATH_TOKEN_RE)) {
			const rel = safeRelPath(match[1]);
			const role = rel ? classifyPathRole(rel) : null;
			if (rel && role && role !== "script") {
				boundedSet(this.state.outputs, rel, role, MAX_CAPTURED_FILES);
			}
		}
		if (isPlainObject(details)) this.recordFilesDelivered(details);
		if (ANALYSIS_TOOLS.has(toolName) || SCIENTIFIC_RUNNER_RE.test(cmd) || metrics.length > 0) {
			this.state.executionStatus = isError || this.state.executionStatus === "failed" ? "failed" : "passed";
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
