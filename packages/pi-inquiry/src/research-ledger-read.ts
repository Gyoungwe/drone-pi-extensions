import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSafeRelativeFile } from "@gyoungwe/node-runtime/path-safety";
import { formatCompactFactsSummary } from "./research-ledger-facts.js";
import {
	RESEARCH_LEDGER_MAX_BYTES,
	RESEARCH_LEDGER_REL_PATH,
	type ResearchFinding,
	type ResearchLedger,
	validateResearchLedger,
} from "./research-ledger-schema.js";
import type { FindingFreshnessEval, LedgerFreshnessReport } from "./research-ledger-types.js";

export const DRIFT_GUARD_LINE =
	"[DRIFT_GUARD] Do not cite findings marked STALE_FILE / MISSING_FILE / SCOPE_DRIFT as current results; recompute under latest scope/files or obtain human waiver.";

interface CacheEntry {
	readonly mtimeMs: number;
	readonly size: number;
	readonly ledger: ResearchLedger;
}

const readCache = new Map<string, CacheEntry>();

export function clearResearchLedgerCache(): void {
	readCache.clear();
}

export function setResearchLedgerCacheEntry(
	safePath: string,
	mtimeMs: number,
	size: number,
	ledger: ResearchLedger,
): void {
	readCache.set(safePath, { mtimeMs, size, ledger });
}

export function resolveResearchLedgerPath(cwd: string): string {
	return join(cwd, RESEARCH_LEDGER_REL_PATH);
}

/** Generate next strictly monotonic ledger ID (`H001`, `F001`, `N001`, ...). */
export function nextLedgerId(prefix: "H" | "F" | "N", existingIds: readonly string[]): string {
	const pattern = new RegExp(`^${prefix}(\\d+)$`);
	let max = 0;
	for (const id of existingIds) {
		const match = pattern.exec(id);
		if (!match?.[1]) continue;
		const parsed = Number.parseInt(match[1], 10);
		if (Number.isSafeInteger(parsed) && parsed > max) max = parsed;
	}
	return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

export function createEmptyResearchLedger(
	projectDir: string,
	now = new Date().toISOString(),
): ResearchLedger {
	return {
		schemaVersion: 2,
		projectDir,
		currentVerdict: "not_tested",
		hypotheses: [],
		findings: [],
		nullChecks: [],
		auditMeta: { createdAt: now, updatedAt: now },
	};
}

export async function readLedgerFromDisk(cwd: string, useCache: boolean): Promise<ResearchLedger | null> {
	const safePath = await resolveSafeRelativeFile(cwd, RESEARCH_LEDGER_REL_PATH, {
		label: "Research ledger",
		maxBytes: RESEARCH_LEDGER_MAX_BYTES,
	});
	if (!safePath) {
		readCache.delete(resolveResearchLedgerPath(cwd));
		return null;
	}
	const info = await lstat(safePath);
	if (useCache) {
		const cached = readCache.get(safePath);
		if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.ledger;
	}
	const raw = await readFile(safePath, "utf8");
	if (Buffer.byteLength(raw, "utf8") > RESEARCH_LEDGER_MAX_BYTES) {
		throw new Error(`Research ledger exceeds maximum size (${RESEARCH_LEDGER_MAX_BYTES} bytes)`);
	}
	const ledger = validateResearchLedger(JSON.parse(raw));
	readCache.set(safePath, { mtimeMs: info.mtimeMs, size: info.size, ledger });
	return ledger;
}

/** Read-only cached loader for `<workspace>/.pi/drone/inquiry/research-ledger.json`. Never creates files. */
export async function readResearchLedger(cwd: string): Promise<ResearchLedger | null> {
	return readLedgerFromDisk(cwd, true);
}

function truncateLine(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	if (maxLen <= 3) return text.slice(0, Math.max(0, maxLen));
	return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function appendWithinBudget(lines: string[], candidate: string, maxChars: number): boolean {
	const currentLen = lines.reduce((sum, line) => sum + line.length, 0) + Math.max(0, lines.length - 1);
	const sep = lines.length > 0 ? 1 : 0;
	const remaining = maxChars - currentLen - sep;
	if (remaining <= 0) return false;
	if (candidate.length <= remaining) {
		lines.push(candidate);
		return true;
	}
	if (remaining >= 24) {
		lines.push(truncateLine(candidate, remaining));
	}
	return false;
}

function buildDriftTags(
	finding: ResearchFinding,
	evalInfo: FindingFreshnessEval | undefined,
	activeVersion: number | undefined,
): string[] {
	if (!evalInfo) return [];
	const tags: string[] = [];
	if (evalInfo.scopeStatus === "scope_drift") {
		const fromV = finding.scopeStamp ? `v${finding.scopeStamp.scopeVersion}` : "unscoped";
		const toV = activeVersion ? `v${activeVersion}` : "v?";
		const suffix = fromV === toV ? `${fromV}->disk_changed` : `${fromV}->${toV}`;
		tags.push(`SCOPE_DRIFT ${suffix}`);
	}
	if (evalInfo.fileFreshness === "stale_file") {
		tags.push(`STALE_FILE: ${evalInfo.changedFiles.slice(0, 2).join(", ")}`);
	} else if (evalInfo.fileFreshness === "missing_file") {
		tags.push(`MISSING_FILE: ${evalInfo.missingFiles.slice(0, 2).join(", ")}`);
	}
	return tags;
}

function buildVerdictFooter(ledger: ResearchLedger): string {
	const supportedCount = ledger.findings.filter((f) => f.verdictClass === "supported").length;
	const exploratoryCount = ledger.findings.length - supportedCount;
	let verified = 0;
	const mismatchFindings: string[] = [];
	for (const finding of ledger.findings) {
		let hasMismatch = false;
		for (const cite of finding.citations) {
			if (cite.validationStatus === "verified" || cite.validationStatus === "verified_normalized") {
				verified += 1;
			}
			if (cite.validationStatus === "mismatch") hasMismatch = true;
		}
		if (hasMismatch) mismatchFindings.push(finding.id);
	}
	const mismatchPart =
		mismatchFindings.length > 0
			? `, ${mismatchFindings.length} mismatch: ${mismatchFindings.slice(0, 4).join("/")}`
			: "";
	const verdictLabel = ledger.currentVerdict.toUpperCase();
	return `Verdict: ${verdictLabel} | Findings: ${supportedCount} supported, ${exploratoryCount} exploratory (${verified} verified${mismatchPart})`;
}

/**
 * Format compact, compaction-resistant context block (`<= maxChars`, default 1200).
 * Priority: (1) rejected hypotheses -> (2) drifted/stale findings + `[DRIFT_GUARD]` ->
 * (3) active hypotheses & recent 4-fact findings -> (4) Verdict footer.
 */
export function formatResearchLedgerContext(
	ledger: ResearchLedger | null,
	maxChars = 1200,
	freshness?: LedgerFreshnessReport,
): string | null {
	if (!ledger) return null;
	const isEmpty =
		ledger.hypotheses.length === 0 &&
		ledger.findings.length === 0 &&
		ledger.nullChecks.length === 0 &&
		ledger.currentVerdict === "not_tested" &&
		!ledger.verdictRationale &&
		!ledger.activeScope;
	if (isEmpty) return null;

	const driftedEntries: Array<{ readonly finding: ResearchFinding; readonly tags: readonly string[] }> = [];
	for (const finding of ledger.findings) {
		const tags = buildDriftTags(
			finding,
			freshness?.freshnessByFindingId[finding.id],
			ledger.activeScope?.scopeVersion,
		);
		if (tags.length > 0) driftedEntries.push({ finding, tags });
	}
	const hasDrift = driftedEntries.length > 0 || Boolean(freshness?.pendingScopeChange);
	const guardReserve = hasDrift ? DRIFT_GUARD_LINE.length + 1 : 0;
	const bodyBudget = Math.max(120, maxChars - guardReserve);

	const lines: string[] = [];
	appendWithinBudget(lines, "[Research Ledger]", bodyBudget);
	if (ledger.activeScope) {
		appendWithinBudget(
			lines,
			`Scope v${ledger.activeScope.scopeVersion}: ${truncateLine(ledger.activeScope.cohortLabel, 80)}`,
			bodyBudget,
		);
	}

	for (const hyp of ledger.hypotheses.filter((h) => h.status === "rejected").slice(0, 6)) {
		const reason = hyp.rejectionReason?.trim() || "rejected";
		const line = `✗ ${hyp.id}: ${truncateLine(hyp.statement, 110)} — DO NOT RETRY: ${truncateLine(reason, 90)}`;
		if (!appendWithinBudget(lines, line, bodyBudget)) break;
	}

	for (const { finding, tags } of driftedEntries.slice(0, 4)) {
		const factStr = formatCompactFactsSummary(finding.facts);
		const factPart = factStr ? ` (${factStr})` : "";
		const line = `! ${finding.id} [${tags.join(" | ")}]${factPart}: ${truncateLine(finding.claim, 90)}`;
		if (!appendWithinBudget(lines, line, bodyBudget)) break;
	}

	for (const hyp of ledger.hypotheses
		.filter((h) => h.status === "testing" || h.status === "pending")
		.slice(0, 4)) {
		const line = `● ${hyp.id} [${hyp.status}]: ${truncateLine(hyp.statement, 120)}`;
		if (!appendWithinBudget(lines, line, bodyBudget)) break;
	}

	if (driftedEntries.length === 0) {
		for (const finding of ledger.findings.slice(-3)) {
			const factStr = formatCompactFactsSummary(finding.facts);
			if (!factStr) continue;
			const line = `• ${finding.id} (${factStr}): ${truncateLine(finding.claim, 90)}`;
			if (!appendWithinBudget(lines, line, bodyBudget)) break;
		}
	}

	appendWithinBudget(lines, buildVerdictFooter(ledger), bodyBudget);
	if (hasDrift) appendWithinBudget(lines, DRIFT_GUARD_LINE, maxChars);
	const output = lines.join("\n");
	return output.length <= maxChars ? output : truncateLine(output, maxChars);
}
