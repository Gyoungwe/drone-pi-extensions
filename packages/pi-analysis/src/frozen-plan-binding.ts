import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import { digestJson } from "@gyoungwe/node-runtime/digest";
import { resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import type { AnalysisIdentity } from "./analysis-contract.js";
import type { ParsedAnalysisRunParams } from "./analysis-run-helpers.js";

const SHA256_RE = /^[a-f0-9]{64}$/iu;

export interface FrozenPlanBindingResult {
	readonly bound: boolean;
	readonly preregistered: boolean;
	readonly executionMode: "preregistered" | "exploratory";
	readonly label?: "探索性运行";
	readonly reason?: string;
	readonly frozenPlanPath?: string;
	readonly planSha256?: string;
	readonly hypothesisId?: string;
	readonly inputDigests: Readonly<Record<string, string>>;
}

function sha256Buffer(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function tryHashTrustedFile(trustedCwd: string, rawPath: string): Promise<string | undefined> {
	try {
		const target = await resolveTrustedPath(trustedCwd, rawPath, "input", "trusted project directory");
		return sha256Buffer(await readFile(target));
	} catch {
		return undefined;
	}
}

async function collectInputDigests(
	trustedCwd: string,
	params: ParsedAnalysisRunParams,
): Promise<Record<string, string>> {
	const digests: Record<string, string> = {};
	const countHash = await tryHashTrustedFile(trustedCwd, params.inputs.countMatrix);
	if (countHash) digests.countMatrix = countHash;
	const designHash = await tryHashTrustedFile(trustedCwd, params.inputs.sampleDesign);
	if (designHash) digests.sampleDesign = designHash;
	return digests;
}

function exploratoryResult(
	reason: string,
	inputDigests: Readonly<Record<string, string>>,
): FrozenPlanBindingResult {
	return {
		bound: false,
		preregistered: false,
		executionMode: "exploratory",
		label: "探索性运行",
		reason,
		inputDigests,
	};
}

function recomputeFrozenPlanSha256(plan: Record<string, unknown>): string {
	const { planSha256: _sha, frozenAt: _at, ...content } = plan;
	return digestJson(content, { undefinedInObject: "null", trailingNewline: true });
}

function methodMatchesPlan(plan: Record<string, unknown>, method: AnalysisIdentity): boolean {
	if (typeof plan.methodId === "string" && plan.methodId.trim()) {
		if (plan.methodId.trim().toLowerCase() !== method.id.toLowerCase()) return false;
	}
	if (Array.isArray(plan.statisticalTests) && plan.statisticalTests.length > 0) {
		const joined = plan.statisticalTests.map((item) => String(item).toLowerCase()).join(" ");
		const methodToken = method.id.toLowerCase();
		if (methodToken && !joined.includes(methodToken) && !plan.methodId) {
			// statisticalTests is descriptive (e.g. "DESeq2 Wald test"); only enforce when methodId is set
			return true;
		}
	}
	return true;
}

async function verifyDeclaredInputDigests(
	trustedCwd: string,
	declared: Record<string, unknown>,
	actual: Readonly<Record<string, string>>,
): Promise<boolean> {
	for (const [key, expectedRaw] of Object.entries(declared)) {
		if (typeof expectedRaw !== "string" || !SHA256_RE.test(expectedRaw)) return false;
		const expected = expectedRaw.toLowerCase();
		const direct = actual[key];
		if (direct !== undefined) {
			if (direct !== expected) return false;
			continue;
		}
		const hashedPath = await tryHashTrustedFile(trustedCwd, key);
		if (!hashedPath || hashedPath !== expected) return false;
	}
	return true;
}

/**
 * Verify frozen study plan binding before execution: checks frozenPlanPath, content SHA-256,
 * declared methodId, hypothesisId, and actual input file SHA-256 digests.
 * Unbound or tampered runs are explicitly marked exploratory and never masquerade as preregistered.
 */
export async function verifyFrozenPlanBinding(
	trustedCwd: string,
	relativeRunDir: string,
	params: ParsedAnalysisRunParams,
	method: AnalysisIdentity,
): Promise<FrozenPlanBindingResult> {
	const inputDigests = await collectInputDigests(trustedCwd, params);
	if (!params.frozenPlanPath && !params.planSha256) {
		return exploratoryResult("no-frozen-plan", inputDigests);
	}
	const rawPlanPath = params.frozenPlanPath ?? `${relativeRunDir}/analysis-plan.json`;
	let resolvedPlanPath: string;
	let parsed: unknown;
	try {
		resolvedPlanPath = await resolveTrustedPath(
			trustedCwd,
			rawPlanPath,
			"frozenPlanPath",
			"trusted project directory",
		);
		parsed = JSON.parse(await readFile(resolvedPlanPath, "utf8"));
	} catch {
		return exploratoryResult("frozen-plan-unreadable", inputDigests);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return exploratoryResult("frozen-plan-invalid", inputDigests);
	}
	const plan = parsed as Record<string, unknown>;
	if (plan.format !== "drone-frozen-analysis-plan" || plan.version !== 1) {
		return exploratoryResult("frozen-plan-invalid-format", inputDigests);
	}
	if (typeof plan.planSha256 !== "string" || !SHA256_RE.test(plan.planSha256)) {
		return exploratoryResult("frozen-plan-invalid-digest", inputDigests);
	}
	const recomputed = recomputeFrozenPlanSha256(plan);
	if (plan.planSha256.toLowerCase() !== recomputed) {
		return exploratoryResult("frozen-plan-tampered", inputDigests);
	}
	if (params.planSha256 && params.planSha256.toLowerCase() !== recomputed) {
		return exploratoryResult("plan-sha256-mismatch", inputDigests);
	}
	const planHypothesisId =
		typeof plan.hypothesisId === "string" && plan.hypothesisId.trim() ? plan.hypothesisId.trim() : undefined;
	if (params.hypothesisId && params.hypothesisId !== planHypothesisId) {
		return exploratoryResult("hypothesis-mismatch", inputDigests);
	}
	if (!methodMatchesPlan(plan, method)) {
		return exploratoryResult("method-mismatch", inputDigests);
	}
	if (plan.inputDigests && typeof plan.inputDigests === "object" && !Array.isArray(plan.inputDigests)) {
		const okInputs = await verifyDeclaredInputDigests(
			trustedCwd,
			plan.inputDigests as Record<string, unknown>,
			inputDigests,
		);
		if (!okInputs) return exploratoryResult("input-digest-mismatch", inputDigests);
	}
	const relPlanPath = relative(trustedCwd, resolvedPlanPath).split(sep).join("/");
	return {
		bound: true,
		preregistered: true,
		executionMode: "preregistered",
		frozenPlanPath: relPlanPath,
		planSha256: recomputed,
		...(planHypothesisId ? { hypothesisId: planHypothesisId } : {}),
		inputDigests,
	};
}
