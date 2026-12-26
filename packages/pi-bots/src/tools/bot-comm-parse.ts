import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ChildReceiptInput } from "../runtime/completion-gate.js";
import { sha256File } from "../store/atomic.js";
import type {
	EvidencePointer,
	HandoffArtifact,
	HandoffCandidate,
	HandoffCheck,
	HandoffFinding,
	ReviewedFileDigest,
} from "../types.js";

export {
	type ScientificAuditContext,
	type ScientificAuditValidationResult,
	validateScientificAudit,
} from "./scientific-audit-validate.js";

const VALID_CHECK_STATUSES = new Set(["passed", "failed", "skipped"]);
const VALID_FINDING_SEVERITIES = new Set(["info", "minor", "warning", "major", "error", "critical"]);

export interface ReportValidationIssue {
	field: string;
	index: number;
	message: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function asRecord(value: unknown): Record<string, unknown> {
	return isPlainRecord(value) ? value : {};
}

export function requiredString(params: Record<string, unknown>, key: string): string {
	const value = typeof params[key] === "string" ? params[key].trim() : "";
	if (!value) throw new Error(`${key} is required.`);
	return value;
}

export function parseArtifacts(value: unknown): HandoffArtifact[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = asRecord(item);
		if (typeof data.path !== "string" || !data.path.trim()) return [];
		return [
			{
				path: data.path.trim(),
				...(typeof data.kind === "string" ? { kind: data.kind } : {}),
				...(typeof data.summary === "string" ? { summary: data.summary } : {}),
			},
		];
	});
}

export function validateChecks(value: unknown): {
	checks: HandoffCheck[];
	issues: ReportValidationIssue[];
} {
	if (value === undefined) return { checks: [], issues: [] };
	if (!Array.isArray(value)) {
		return {
			checks: [],
			issues: [
				{
					field: "checksRun",
					index: -1,
					message:
						'checksRun must be an array of { name: string, status: "passed" | "failed" | "skipped", summary?: string }.',
				},
			],
		};
	}
	const checks: HandoffCheck[] = [];
	const issues: ReportValidationIssue[] = [];
	for (const [index, item] of value.entries()) {
		if (!isPlainRecord(item)) {
			issues.push({
				field: "checksRun",
				index,
				message: `checksRun[${index}]: expected object { name, status: "passed"|"failed"|"skipped", summary? }.`,
			});
			continue;
		}
		const name = typeof item.name === "string" ? item.name.trim() : "";
		const status = item.status;
		const badKeys: string[] = [];
		if (!name) badKeys.push("check" in item ? 'missing "name" (found "check")' : 'missing non-empty "name"');
		if (typeof status !== "string" || !VALID_CHECK_STATUSES.has(status)) {
			badKeys.push(
				"result" in item
					? `invalid "status" (found "result"=${JSON.stringify(item.result)}; expected "passed"|"failed"|"skipped")`
					: `invalid "status"=${JSON.stringify(status)} (expected "passed"|"failed"|"skipped")`,
			);
		}
		if (badKeys.length > 0) {
			issues.push({
				field: "checksRun",
				index,
				message: `checksRun[${index}]: ${badKeys.join("; ")}. Expected { name: string, status: "passed"|"failed"|"skipped", summary?: string }.`,
			});
			continue;
		}
		checks.push({
			name,
			status: status as HandoffCheck["status"],
			...(typeof item.summary === "string" ? { summary: item.summary } : {}),
		});
	}
	return { checks, issues };
}

export function parseChecks(value: unknown): HandoffCheck[] {
	return validateChecks(value).checks;
}

export function validateEvidence(
	value: unknown,
	fieldPath = "evidence",
): { evidence: EvidencePointer[]; issues: ReportValidationIssue[] } {
	if (value === undefined) return { evidence: [], issues: [] };
	if (!Array.isArray(value)) {
		return {
			evidence: [],
			issues: [
				{
					field: fieldPath,
					index: -1,
					message: `${fieldPath}: expected array of { path: string, lineStart?, lineEnd?, quote?, note? } objects, got ${typeof value}.`,
				},
			],
		};
	}
	const evidence: EvidencePointer[] = [];
	const issues: ReportValidationIssue[] = [];
	for (const [index, item] of value.entries()) {
		if (!isPlainRecord(item) || typeof item.path !== "string" || !item.path.trim()) {
			issues.push({
				field: fieldPath,
				index,
				message: `${fieldPath}[${index}]: requires object with non-empty string "path" (expected { path, lineStart?, lineEnd?, quote?, note? }).`,
			});
			continue;
		}
		const itemBad: string[] = [];
		if (
			item.lineStart !== undefined &&
			(!Number.isInteger(item.lineStart) || (item.lineStart as number) < 1)
		) {
			itemBad.push(`"lineStart" must be an integer >= 1`);
		}
		if (item.lineEnd !== undefined && (!Number.isInteger(item.lineEnd) || (item.lineEnd as number) < 1)) {
			itemBad.push(`"lineEnd" must be an integer >= 1`);
		}
		if (
			Number.isInteger(item.lineStart) &&
			Number.isInteger(item.lineEnd) &&
			(item.lineEnd as number) < (item.lineStart as number)
		) {
			itemBad.push(`"lineEnd" must be >= "lineStart"`);
		}
		if (item.quote !== undefined && typeof item.quote !== "string") {
			itemBad.push(`"quote" must be a string`);
		}
		if (item.note !== undefined && typeof item.note !== "string") {
			itemBad.push(`"note" must be a string`);
		}
		if (itemBad.length > 0) {
			issues.push({
				field: fieldPath,
				index,
				message: `${fieldPath}[${index}]: ${itemBad.join("; ")}.`,
			});
			continue;
		}
		evidence.push({
			path: item.path.trim(),
			...(typeof item.lineStart === "number" ? { lineStart: item.lineStart } : {}),
			...(typeof item.lineEnd === "number" ? { lineEnd: item.lineEnd } : {}),
			...(typeof item.quote === "string" ? { quote: item.quote } : {}),
			...(typeof item.note === "string" ? { note: item.note } : {}),
		});
	}
	return { evidence, issues };
}

export function parseEvidence(value: unknown): EvidencePointer[] {
	return validateEvidence(value).evidence;
}

export function validateFindings(
	value: unknown,
	requireEvidence: boolean,
): { findings: HandoffFinding[]; dropped: number; issues: ReportValidationIssue[] } {
	if (value === undefined) return { findings: [], dropped: 0, issues: [] };
	if (!Array.isArray(value)) {
		return {
			findings: [],
			dropped: 0,
			issues: [
				{
					field: "findings",
					index: -1,
					message:
						"findings must be an array of { message: string, severity?: string, evidence?: EvidencePointer[] }.",
				},
			],
		};
	}
	const findings: HandoffFinding[] = [];
	const issues: ReportValidationIssue[] = [];
	let dropped = 0;
	for (const [index, item] of value.entries()) {
		if (!isPlainRecord(item)) {
			issues.push({
				field: "findings",
				index,
				message: `findings[${index}]: expected object { message: string, severity?: string, evidence?: [{ path, ... }] }.`,
			});
			continue;
		}
		const message = typeof item.message === "string" ? item.message.trim() : "";
		const evRes = validateEvidence(item.evidence, `findings[${index}].evidence`);
		const itemIssues: ReportValidationIssue[] = [];
		if (!message) {
			const hint = "summary" in item ? 'missing "message" (found "summary")' : 'missing non-empty "message"';
			itemIssues.push({
				field: "findings",
				index,
				message: `findings[${index}]: ${hint}. Expected { message: string, severity?: string, evidence?: [{ path, ... }] }.`,
			});
		}
		if (
			item.severity !== undefined &&
			(typeof item.severity !== "string" || !VALID_FINDING_SEVERITIES.has(item.severity.trim()))
		) {
			itemIssues.push({
				field: "findings",
				index,
				message: `findings[${index}]: invalid "severity"=${JSON.stringify(item.severity)} (expected one of info|minor|warning|major|error|critical).`,
			});
		}
		itemIssues.push(...evRes.issues);
		if (itemIssues.length > 0) {
			issues.push(...itemIssues);
			continue;
		}
		if (requireEvidence && evRes.evidence.length === 0) {
			dropped += 1;
			continue;
		}
		findings.push({
			message,
			...(typeof item.severity === "string" && item.severity.trim()
				? { severity: item.severity.trim() }
				: {}),
			evidence: evRes.evidence,
		});
	}
	return { findings, dropped, issues };
}

export function parseFindings(
	value: unknown,
	requireEvidence: boolean,
): { findings: HandoffFinding[]; dropped: number } {
	const { findings, dropped } = validateFindings(value, requireEvidence);
	return { findings, dropped };
}

export function formatReportValidationError(issues: readonly ReportValidationIssue[]): string {
	const lines = issues.slice(0, 12).map((issue) => `- ${issue.message}`);
	const extra = issues.length > 12 ? `\n- ... and ${issues.length - 12} more validation error(s).` : "";
	return `Report rejected due to ${issues.length} invalid structured field item(s) (invalidItems=${issues.length}); nothing was saved or signed. Fix these fields and resubmit:\n${lines.join("\n")}${extra}`;
}

export function parseCandidates(value: unknown): HandoffCandidate[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = asRecord(item);
		const title = typeof data.title === "string" ? data.title.trim() : "";
		const summary = typeof data.summary === "string" ? data.summary.trim() : "";
		if (!title || !summary) return [];
		const evidence = parseEvidence(data.evidence);
		return [
			{
				id:
					typeof data.id === "string" && data.id.trim() ? data.id.trim() : `cand-${randomUUID().slice(0, 8)}`,
				kind: typeof data.kind === "string" && data.kind.trim() ? data.kind.trim() : "note",
				title,
				summary,
				...(data.payload && typeof data.payload === "object"
					? { payload: data.payload as Record<string, unknown> }
					: {}),
				...(evidence.length > 0 ? { evidence } : {}),
				status: "pending" as const,
			},
		];
	});
}

export function reviewedFiles(value: unknown, cwd: string): ReviewedFileDigest[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (typeof entry !== "string" || !entry.trim()) return [];
		const path = resolve(cwd, entry.trim());
		const sha256 = sha256File(path);
		return sha256 ? [{ path, sha256 }] : [];
	});
}

export function parseReceiptFields(
	params: Record<string, unknown>,
	cwd: string,
): Pick<ChildReceiptInput, "artifacts" | "checksRun" | "reportPath" | "nextAction" | "reviewedFiles"> {
	return {
		artifacts: parseArtifacts(params.artifacts),
		checksRun: parseChecks(params.checksRun),
		reviewedFiles: reviewedFiles(params.reviewedFiles ?? params.reviewed_files, cwd),
		...(typeof params.reportPath === "string" ? { reportPath: params.reportPath } : {}),
		...(typeof params.nextAction === "string" ? { nextAction: params.nextAction } : {}),
	};
}
