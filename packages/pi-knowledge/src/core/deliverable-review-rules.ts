import { createHash } from "node:crypto";
import {
	type MetacognitiveArtifact,
	type MetacognitiveArtifactNumber,
	type MetacognitiveSnapshot,
	SHA256,
} from "./metacognitive-policy.js";

export type ReviewerSeverity = "low" | "medium" | "high";
export type ReviewerTrigger = "deliverable-write" | "milestone-complete" | "publication-projection";

export interface DeliverableReviewLocation {
	kind: "body" | "paragraph" | "line" | "artifact";
	paragraph?: number;
	line?: number;
	artifactId?: string;
	path?: string;
}

export interface DeliverableReviewFinding {
	id: string;
	code:
		| "untraceable-number"
		| "figure-code-mismatch"
		| "citation-without-receipt"
		| "review-timeout"
		| "review-budget-exhausted";
	severity: ReviewerSeverity;
	location: DeliverableReviewLocation;
	detail: string;
	suggestion: string;
	handled: boolean;
	independent?: boolean;
	nonIndependentReason?: string;
}

export interface ReviewDeliverableRecord {
	id: string;
	path?: string;
	kind?: string;
	sha256?: string;
	attemptId?: string;
	receiptId?: string;
}

export interface ReviewAttemptRecord {
	id: string;
	artifactIds?: readonly string[];
	startedAt?: string;
	finishedAt?: string;
	/** Latest output hashes keyed by artifact id. */
	outputs?: readonly { artifactId: string; sha256: string }[];
	/** Compatibility shape used by inquiry/compute adapters. */
	artifactSha256?: Readonly<Record<string, string>>;
}

export interface ReviewReadReceipt {
	path: string;
	hash?: string;
	receiptRef?: string;
	text?: string;
	numbers?: readonly MetacognitiveArtifactNumber[];
}

export interface DeliverableReviewSnapshot extends MetacognitiveSnapshot {
	/** Public answer/deliverable body. `answer` is accepted as a compatibility alias. */
	body?: string;
	answer?: string;
	deliverables?: readonly ReviewDeliverableRecord[];
	attempts?: readonly ReviewAttemptRecord[];
	readReceipts?: readonly ReviewReadReceipt[];
	/** Optional explicit citations when the body is not available. */
	citations?: readonly string[];
}

export interface DeliverableReviewResult {
	contentHash: string;
	findings: readonly DeliverableReviewFinding[];
}

const NUMBER = /(?<![\w])[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?%?/gi;
const CITATION = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;

type AddFinding = (finding: Omit<DeliverableReviewFinding, "id" | "handled">, subject: string) => void;

function bounded(value: unknown, max = 300): string {
	return String(value ?? "")
		.replace(/[\r\n]+/g, " ")
		.slice(0, max);
}

function normalizePath(path: string): string {
	const normalized = path.trim().replaceAll("\\", "/");
	return normalized.endsWith(".md") ? normalized : `${normalized}.md`;
}

function numericValue(token: string): number | null {
	const parsed = Number(token.replace(/%$/, ""));
	return Number.isFinite(parsed) ? parsed : null;
}

function numberMatches(token: string, value: unknown): boolean {
	const parsed = numericValue(token);
	if (parsed == null) return false;
	const candidate = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(candidate)) return false;
	const tolerance = Math.max(1e-9, Math.abs(candidate) * 1e-6);
	return Math.abs(parsed - candidate) <= tolerance;
}

function numberIsTraceable(
	token: string,
	artifacts: readonly MetacognitiveArtifact[],
	receipts: readonly ReviewReadReceipt[],
): boolean {
	for (const artifact of artifacts) {
		if (artifact.numbers?.some((item) => numberMatches(token, item.value))) return true;
		if (
			typeof artifact.text === "string" &&
			artifact.text.match(NUMBER)?.some((value) => numberMatches(token, value))
		)
			return true;
	}
	for (const receipt of receipts) {
		if (!receipt.receiptRef && !receipt.hash) continue;
		if (receipt.numbers?.some((item) => numberMatches(token, item.value))) return true;
		if (
			typeof receipt.text === "string" &&
			receipt.text.match(NUMBER)?.some((value) => numberMatches(token, value))
		)
			return true;
	}
	return false;
}

function locationFor(body: string, offset: number, path?: string): DeliverableReviewLocation {
	const before = body.slice(0, offset);
	return {
		kind: "body",
		paragraph: before.split(/\n\s*\n/u).length,
		line: before.split("\n").length,
		...(path ? { path } : {}),
	};
}

function findingId(code: string, location: DeliverableReviewLocation, subject: string): string {
	return createHash("sha256")
		.update(
			`${code}\0${location.line ?? ""}\0${location.paragraph ?? ""}\0${location.artifactId ?? ""}\0${subject}`,
		)
		.digest("hex")
		.slice(0, 24);
}

function citationPaths(
	body: string,
	explicit: readonly string[] | undefined,
	findings: DeliverableReviewSnapshot["findings"],
): string[] {
	const paths = new Set<string>(explicit ?? []);
	for (const match of body.matchAll(CITATION)) paths.add(normalizePath(match[1] ?? ""));
	for (const finding of findings ?? [])
		for (const path of finding.citationPaths ?? []) paths.add(normalizePath(path));
	return [...paths].filter(Boolean);
}

function latestAttemptFor(
	deliverable: ReviewDeliverableRecord,
	attempts: readonly ReviewAttemptRecord[],
): ReviewAttemptRecord | undefined {
	const related = attempts.filter(
		(attempt) =>
			(deliverable.attemptId && attempt.id === deliverable.attemptId) ||
			attempt.artifactIds?.includes(deliverable.id),
	);
	return [...related].sort((left, right) => {
		const leftTime = left.finishedAt ?? left.startedAt ?? "";
		const rightTime = right.finishedAt ?? right.startedAt ?? "";
		return leftTime.localeCompare(rightTime);
	})[related.length - 1];
}

function attemptHash(attempt: ReviewAttemptRecord | undefined, artifactId: string): string | undefined {
	const output = attempt?.outputs?.find((item) => item.artifactId === artifactId)?.sha256;
	return output ?? attempt?.artifactSha256?.[artifactId];
}

function isFigure(deliverable: ReviewDeliverableRecord): boolean {
	return (
		/^(figure|image|plot)$/i.test(deliverable.kind ?? "") ||
		/\.(?:png|jpe?g|gif|svg|tiff?|webp)$/i.test(deliverable.path ?? "")
	);
}

function checkUntraceableNumbers(
	body: string,
	artifacts: readonly MetacognitiveArtifact[],
	receipts: readonly ReviewReadReceipt[],
	add: AddFinding,
): void {
	for (const match of body.matchAll(NUMBER)) {
		const token = match[0];
		const offset = match.index ?? 0;
		if (numberIsTraceable(token, artifacts, receipts)) continue;
		add(
			{
				code: "untraceable-number",
				severity: "high",
				location: locationFor(body, offset),
				detail: `正文数字 ${bounded(token, 80)} 找不到交付物数值或带读回执的来源。`,
				suggestion: "补充对应结果数值或实际读取来源的记录，再保留该数字。",
			},
			token,
		);
	}
}

function checkFigureDeliverables(
	deliverables: readonly ReviewDeliverableRecord[],
	attempts: readonly ReviewAttemptRecord[],
	add: AddFinding,
): void {
	for (const deliverable of deliverables) {
		if (!isFigure(deliverable)) continue;
		const location: DeliverableReviewLocation = {
			kind: "artifact",
			artifactId: deliverable.id,
			...(deliverable.path ? { path: deliverable.path } : {}),
		};
		const attempt = latestAttemptFor(deliverable, attempts);
		if (!attempt) {
			add(
				{
					code: "figure-code-mismatch",
					severity: "high",
					location,
					detail: `图片产物 ${bounded(deliverable.id)} 没有关联 AttemptRecord。`,
					suggestion: "把图片绑定到最近一次产生它的 AttemptRecord，并保留产出哈希。",
				},
				deliverable.id,
			);
			continue;
		}
		const outputHash = attemptHash(attempt, deliverable.id);
		if (
			!SHA256.test(String(deliverable.sha256 ?? "")) ||
			!SHA256.test(String(outputHash ?? "")) ||
			deliverable.sha256?.toLowerCase() !== outputHash?.toLowerCase()
		)
			add(
				{
					code: "figure-code-mismatch",
					severity: "high",
					location,
					detail: `图片产物 ${bounded(deliverable.id)} 的 sha256 与最近一次 AttemptRecord 产出不一致。`,
					suggestion: "重新核对图片和代码产出的哈希，或重新生成并绑定同一次尝试。",
				},
				deliverable.id,
			);
	}
}

function checkCitationReceipts(
	body: string,
	snapshot: DeliverableReviewSnapshot,
	artifacts: readonly MetacognitiveArtifact[],
	receipts: readonly ReviewReadReceipt[],
	add: AddFinding,
): void {
	const receiptByPath = new Map(receipts.map((receipt) => [normalizePath(receipt.path), receipt]));
	for (const path of citationPaths(body, snapshot.citations, snapshot.findings)) {
		const receipt = receiptByPath.get(path);
		if (receipt?.receiptRef || receipt?.hash) continue;
		const artifact = artifacts.find(
			(item) =>
				normalizePath(item.path) === path &&
				(item as MetacognitiveArtifact & { receiptId?: string }).receiptId,
		);
		if (artifact) continue;
		const offset = body.indexOf(path.replace(/\.md$/i, ""));
		add(
			{
				code: "citation-without-receipt",
				severity: "medium",
				location: locationFor(body, offset >= 0 ? offset : 0, path),
				detail: `引用 ${bounded(path, 240)} 没有对应的读取记录。`,
				suggestion: "先读取来源并保留当前内容校验信息，再引用该来源。",
			},
			path,
		);
	}
}

export function reviewRules(snapshot: DeliverableReviewSnapshot): DeliverableReviewFinding[] {
	if (snapshot.enabled === false) return [];
	const body = snapshot.body ?? snapshot.answer ?? "";
	const artifacts = Array.isArray(snapshot.artifacts) ? snapshot.artifacts : [];
	const receipts = Array.isArray(snapshot.readReceipts) ? snapshot.readReceipts : [];
	const findings: DeliverableReviewFinding[] = [];
	const add: AddFinding = (finding, subject) => {
		findings.push({ ...finding, id: findingId(finding.code, finding.location, subject), handled: false });
	};
	checkUntraceableNumbers(body, artifacts, receipts, add);
	checkFigureDeliverables(
		Array.isArray(snapshot.deliverables) ? snapshot.deliverables : [],
		Array.isArray(snapshot.attempts) ? snapshot.attempts : [],
		add,
	);
	checkCitationReceipts(body, snapshot, artifacts, receipts, add);
	return findings;
}

/** Stable across object property order; evidence changes still invalidate the review. */
export function reviewContentHash(snapshot: DeliverableReviewSnapshot): string {
	const stable = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(stable);
		if (value && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value)
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([key, item]) => [key, stable(item)]),
			);
		return value;
	};
	return createHash("sha256")
		.update(JSON.stringify(stable(snapshot ?? null)))
		.digest("hex");
}

export function reviewDeliverable(snapshot: DeliverableReviewSnapshot): DeliverableReviewResult {
	const contentHash = reviewContentHash(snapshot);
	return { contentHash, findings: reviewRules(snapshot) };
}
