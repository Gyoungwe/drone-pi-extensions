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

export function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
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

export function parseChecks(value: unknown): HandoffCheck[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = asRecord(item);
		if (
			typeof data.name !== "string" ||
			(data.status !== "passed" && data.status !== "failed" && data.status !== "skipped")
		) {
			return [];
		}
		return [
			{
				name: data.name,
				status: data.status,
				...(typeof data.summary === "string" ? { summary: data.summary } : {}),
			},
		];
	});
}

export function parseEvidence(value: unknown): EvidencePointer[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = asRecord(item);
		if (typeof data.path !== "string" || !data.path.trim()) return [];
		return [
			{
				path: data.path.trim(),
				...(typeof data.lineStart === "number" ? { lineStart: data.lineStart } : {}),
				...(typeof data.lineEnd === "number" ? { lineEnd: data.lineEnd } : {}),
				...(typeof data.quote === "string" ? { quote: data.quote } : {}),
				...(typeof data.note === "string" ? { note: data.note } : {}),
			},
		];
	});
}

export function parseFindings(
	value: unknown,
	requireEvidence: boolean,
): { findings: HandoffFinding[]; dropped: number } {
	if (!Array.isArray(value)) return { findings: [], dropped: 0 };
	const findings: HandoffFinding[] = [];
	let dropped = 0;
	for (const item of value) {
		const data = asRecord(item);
		const message = typeof data.message === "string" ? data.message.trim() : "";
		if (!message) continue;
		const evidence = parseEvidence(data.evidence);
		if (requireEvidence && evidence.length === 0) {
			dropped += 1;
			continue;
		}
		findings.push({ message, evidence });
	}
	return { findings, dropped };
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
