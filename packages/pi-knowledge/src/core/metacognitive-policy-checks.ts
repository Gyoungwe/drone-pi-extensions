import {
	type MetacognitiveArtifact,
	type MetacognitiveDiagnostic,
	type MetacognitiveEvidenceFinding,
	type MetacognitiveExecutedWorkflow,
	type MetacognitiveFailure,
	type MetacognitiveFinding,
	type MetacognitiveFindingUse,
	type MetacognitiveMethodClaim,
	type MetacognitiveNumberClaim,
	type MetacognitiveWarning,
	SHA256,
} from "./metacognitive-policy-types.js";

const MAX_FAILURES = 16;
const MAX_TEXT = 600;

export interface MetacognitiveCheckContext {
	answer: string;
	citations: Set<string>;
	artifacts: Map<string, MetacognitiveArtifact>;
	checkedPaths: Set<string>;
	failures: MetacognitiveFailure[];
	warnings: MetacognitiveWarning[];
}

function bounded(value: unknown, max = MAX_TEXT): string {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return String(text ?? "")
		.replaceAll(/[\r\n]+/g, " ")
		.slice(0, max);
}

function sameValue(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (
		typeof left === "number" &&
		typeof right === "number" &&
		Number.isFinite(left) &&
		Number.isFinite(right)
	)
		return left === right;
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

function hasKey(value: object, key: string): boolean {
	return Object.hasOwn(value, key);
}

function subset(
	expected: Readonly<Record<string, unknown>> | undefined,
	observed: Readonly<Record<string, unknown>> | undefined,
): string[] {
	if (!expected) return [];
	if (!observed) return Object.keys(expected);
	return Object.keys(expected).filter(
		(key) => !hasKey(observed, key) || !sameValue(expected[key], observed[key]),
	);
}

function numberValue(value: number | string): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	const parsed = Number(value);
	return Number.isFinite(parsed) && value.trim() !== "" ? parsed : null;
}

function numberMatches(expected: number | string, observed: number | string, tolerance = 0): boolean {
	const left = numberValue(expected);
	const right = numberValue(observed);
	if (left !== null && right !== null) return Math.abs(left - right) <= Math.max(0, tolerance);
	return String(expected).trim() === String(observed).trim();
}

function artifactHasNumber(artifact: MetacognitiveArtifact, claim: MetacognitiveNumberClaim): boolean {
	const tolerance =
		claim.rounding?.tolerance ??
		(typeof claim.rounding?.digits === "number" && claim.rounding.digits >= 0
			? 0.5 * 10 ** -claim.rounding.digits
			: 0);
	if (artifact.numbers?.some((item) => numberMatches(claim.value, item.value, item.tolerance ?? tolerance)))
		return true;
	if (typeof artifact.text !== "string") return false;
	const rendered = claim.rendered ?? String(claim.value);
	if (artifact.text.includes(rendered)) return true;
	return artifact.text.includes(String(claim.value));
}

export function citedPaths(answer: string): Set<string> {
	return new Set(
		Array.from(answer.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g), (match) => {
			const path = (match[1] || "").trim();
			return path.endsWith(".md") ? path : `${path}.md`;
		}),
	);
}

function addFailure(failures: MetacognitiveFailure[], failure: MetacognitiveFailure): void {
	if (failures.length < MAX_FAILURES) failures.push(failure);
}

function addWarning(warnings: MetacognitiveWarning[], warning: MetacognitiveWarning): void {
	if (warnings.length < 8) warnings.push(warning);
}

export function checkArtifact(
	ctx: MetacognitiveCheckContext,
	path: string,
	subject: string,
): MetacognitiveArtifact | undefined {
	const artifact = ctx.artifacts.get(path);
	if (!artifact) {
		addFailure(ctx.failures, {
			code: "artifact-checksum-stale",
			subject,
			detail: `No current checksum receipt for ${bounded(path, 240)}`,
			path,
		});
		return undefined;
	}
	if (artifact.status === "pending-review" && ctx.citations.has(path))
		addFailure(ctx.failures, {
			code: "artifact-pending-review",
			subject: path,
			detail: `Artifact ${bounded(path, 240)} is pending review after a revoked decision`,
			path,
		});
	if (artifact.reproducibility === "not-reproducible")
		addWarning(ctx.warnings, {
			code: "artifact-not-reproducible",
			subject,
			detail: `Cited artifact has no recorded code fingerprint or run provenance: ${bounded(path, 240)}`,
			path,
		});
	if (!SHA256.test(String(artifact.sha256 || "")) || !SHA256.test(String(artifact.currentSha256 || ""))) {
		addFailure(ctx.failures, {
			code: "artifact-checksum-stale",
			subject,
			detail: `Missing or malformed checksum receipt for ${bounded(path, 240)}`,
			path,
		});
	} else if (artifact.sha256?.toLowerCase() !== artifact.currentSha256?.toLowerCase()) {
		addFailure(ctx.failures, {
			code: "artifact-checksum-stale",
			subject,
			detail: `Cited artifact changed after observation (${bounded(artifact.sha256, 16)}… → ${bounded(artifact.currentSha256, 16)}…)`,
			path,
		});
	}
	ctx.checkedPaths.add(path);
	return artifact;
}

export function checkNumberClaims(
	ctx: MetacognitiveCheckContext,
	numbers: readonly MetacognitiveNumberClaim[] | undefined,
): void {
	for (const claim of Array.isArray(numbers) ? numbers : []) {
		if (!claim || typeof claim.artifactPath !== "string") {
			addFailure(ctx.failures, {
				code: "metacognition-invalid",
				subject: "report-number",
				detail: "A report number has no cited artifact path",
			});
			continue;
		}
		const rendered = claim.rendered ?? String(claim.value);
		if (!ctx.answer.includes(rendered)) {
			addFailure(ctx.failures, {
				code: "report-number-unbound",
				subject: claim.id || rendered,
				detail: `Reported number ${bounded(rendered, 80)} is not present in the final answer`,
				path: claim.artifactPath,
			});
		}
		if (!ctx.citations.has(claim.artifactPath)) {
			addFailure(ctx.failures, {
				code: "report-number-unbound",
				subject: claim.id || rendered,
				detail: `Reported number ${bounded(rendered, 80)} is not tied to citation ${bounded(claim.artifactPath, 240)}`,
				path: claim.artifactPath,
			});
		}
		const artifact = checkArtifact(ctx, claim.artifactPath, claim.id || rendered);
		if (artifact && !artifactHasNumber(artifact, claim))
			addFailure(ctx.failures, {
				code: "report-number-unbound",
				subject: claim.id || rendered,
				detail: `Artifact does not contain ${bounded(String(claim.value), 80)} with the declared rounding`,
				path: claim.artifactPath,
			});
	}
}

export function checkMethodClaims(
	ctx: MetacognitiveCheckContext,
	methods: readonly MetacognitiveMethodClaim[] | undefined,
	executed: MetacognitiveExecutedWorkflow | undefined,
): void {
	for (const method of Array.isArray(methods) ? methods : []) {
		if (!method || typeof method.description !== "string" || !method.description.trim()) {
			addFailure(ctx.failures, {
				code: "metacognition-invalid",
				subject: "method",
				detail: "Method description is empty",
			});
			continue;
		}
		if (!ctx.answer.includes(method.description))
			addFailure(ctx.failures, {
				code: "method-mismatch",
				subject: method.id || method.description,
				detail: "Method description is not present in the final answer",
			});
		if (!executed) {
			addFailure(ctx.failures, {
				code: "method-mismatch",
				subject: method.id || method.description,
				detail: "No host-observed workflow execution was supplied",
			});
			continue;
		}
		if (method.workflow && !executed.workflows?.includes(method.workflow))
			addFailure(ctx.failures, {
				code: "method-mismatch",
				subject: method.id || method.workflow,
				detail: `Workflow ${bounded(method.workflow, 120)} was not observed`,
			});
		for (const module of method.modules || [])
			if (!executed.modules?.includes(module))
				addFailure(ctx.failures, {
					code: "method-mismatch",
					subject: method.id || module,
					detail: `Module ${bounded(module, 120)} was not observed`,
				});
		for (const key of subset(method.params, executed.params))
			addFailure(ctx.failures, {
				code: "method-mismatch",
				subject: method.id || key,
				detail: `Parameter ${bounded(key, 120)} differs from the observed workflow`,
			});
	}
}

export function collectFindings(
	ctx: MetacognitiveCheckContext,
	rawFindings: readonly MetacognitiveFinding[] | undefined,
): { findingMap: Map<string, MetacognitiveFinding>; findingEvidence: MetacognitiveEvidenceFinding[] } {
	const findingMap = new Map<string, MetacognitiveFinding>();
	const findingEvidence: MetacognitiveEvidenceFinding[] = [];
	for (const rawFinding of Array.isArray(rawFindings) ? rawFindings : []) {
		const finding = rawFinding as MetacognitiveFinding;
		if (!finding || typeof finding.id !== "string" || typeof finding.text !== "string") {
			addFailure(ctx.failures, {
				code: "metacognition-invalid",
				subject: "finding",
				detail: "Finding is malformed",
			});
			continue;
		}
		findingMap.set(finding.id, finding);
		const paths: string[] = Array.from(
			new Set(
				(Array.isArray(finding.citationPaths) ? finding.citationPaths : ([] as unknown[])).filter(
					(path): path is string => typeof path === "string",
				),
			),
		);
		findingEvidence.push({
			id: finding.id,
			text: bounded(finding.text),
			label: finding.label,
			citationPaths: paths,
		});
		for (const path of paths) {
			if (!ctx.citations.has(path))
				addFailure(ctx.failures, {
					code: "finding-label-conflict",
					subject: finding.id,
					detail: `Finding is missing its cited artifact ${bounded(path, 240)}`,
					path,
				});
			else checkArtifact(ctx, path, finding.id);
		}
	}
	return { findingMap, findingEvidence };
}

export function checkFindingUses(
	ctx: MetacognitiveCheckContext,
	uses: readonly MetacognitiveFindingUse[] | undefined,
	findingMap: Map<string, MetacognitiveFinding>,
): void {
	for (const use of Array.isArray(uses) ? uses : []) {
		const finding = findingMap.get(use?.findingId || "");
		if (!finding) {
			addFailure(ctx.failures, {
				code: "finding-label-conflict",
				subject: use?.findingId || "finding",
				detail: "The final answer references an unknown finding",
			});
			continue;
		}
		if (["exploratory", "overturned", "unstable"].includes(finding.label)) {
			const invalidRole =
				finding.label === "exploratory"
					? ["conclusion", "validation"].includes(use.role)
					: use.role !== "exploratory";
			if (invalidRole)
				addFailure(ctx.failures, {
					code: "finding-label-conflict",
					subject: finding.id,
					detail: `Finding labelled ${finding.label} cannot be used as ${use.role}`,
				});
		}
	}
}

export function checkDiagnostics(
	ctx: MetacognitiveCheckContext,
	diagnostics: readonly MetacognitiveDiagnostic[] | undefined,
): void {
	for (const diagnostic of Array.isArray(diagnostics) ? diagnostics : []) {
		if (
			!diagnostic ||
			typeof diagnostic.id !== "string" ||
			!sameValue(diagnostic.reported, diagnostic.observed)
		)
			addFailure(ctx.failures, {
				code: "diagnostic-drift",
				subject: diagnostic?.id || "diagnostic",
				detail: `Reported diagnostic differs from the observed control/result (${bounded(diagnostic?.reported)} vs ${bounded(diagnostic?.observed)})`,
			});
	}
}
