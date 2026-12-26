import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSafeRelativeFile } from "@gyoungwe/node-runtime/path-safety";
import {
	RESEARCH_LEDGER_MAX_BYTES,
	RESEARCH_LEDGER_REL_PATH,
	type ResearchLedger,
	validateResearchLedger,
} from "./research-ledger-schema.js";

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
		schemaVersion: 1,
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
 * Priority: (1) rejected hypotheses (DO NOT RETRY, max 6) -> (2) active testing/pending (max 4) -> (3) Verdict & mismatch summary.
 * Returns `null` when ledger is missing or empty (zero-char injection).
 */
export function formatResearchLedgerContext(ledger: ResearchLedger | null, maxChars = 1200): string | null {
	if (!ledger) return null;
	const isEmpty =
		ledger.hypotheses.length === 0 &&
		ledger.findings.length === 0 &&
		ledger.nullChecks.length === 0 &&
		ledger.currentVerdict === "not_tested" &&
		!ledger.verdictRationale;
	if (isEmpty) return null;

	const lines: string[] = [];
	appendWithinBudget(lines, "[Research Ledger]", maxChars);

	const rejected = ledger.hypotheses.filter((h) => h.status === "rejected").slice(0, 6);
	for (const hyp of rejected) {
		const reason = hyp.rejectionReason?.trim() || "rejected";
		const stmt = truncateLine(hyp.statement, 110);
		const line = `✗ ${hyp.id}: ${stmt} — DO NOT RETRY: ${truncateLine(reason, 90)}`;
		if (!appendWithinBudget(lines, line, maxChars)) break;
	}

	const active = ledger.hypotheses
		.filter((h) => h.status === "testing" || h.status === "pending")
		.slice(0, 4);
	for (const hyp of active) {
		const line = `● ${hyp.id} [${hyp.status}]: ${truncateLine(hyp.statement, 120)}`;
		if (!appendWithinBudget(lines, line, maxChars)) break;
	}

	appendWithinBudget(lines, buildVerdictFooter(ledger), maxChars);
	const output = lines.join("\n");
	return output.length <= maxChars ? output : truncateLine(output, maxChars);
}
