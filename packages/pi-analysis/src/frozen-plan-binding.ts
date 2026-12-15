import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import { digestJson } from "@gyoungwe/node-runtime/digest";
import { resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import type { AnalysisIdentity } from "./analysis-contract.js";
import type { ParsedAnalysisRunParams } from "./analysis-run-helpers.js";

const SHA256_RE = /^[a-f0-9]{64}$/iu;
const INPUT_SLOT_KEYS = new Set(["countMatrix", "sampleDesign"]);
const PLAN_DIGEST_OPTS = { undefinedInObject: "null", trailingNewline: true } as const;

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

interface ActualExecutionInputs {
	readonly bySlot: Readonly<Record<string, string>>;
	readonly byResolvedPath: ReadonlyMap<string, string>;
}

function sha256Buffer(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function tryResolveAndHashTrustedFile(
	trustedCwd: string,
	rawPath: string,
): Promise<{ readonly resolvedPath: string; readonly digest: string } | undefined> {
	try {
		const resolvedPath = await resolveTrustedPath(trustedCwd, rawPath, "input", "trusted project directory");
		return { resolvedPath, digest: sha256Buffer(await readFile(resolvedPath)) };
	} catch {
		return undefined;
	}
}

async function collectActualInputs(
	trustedCwd: string,
	params: ParsedAnalysisRunParams,
): Promise<ActualExecutionInputs> {
	const bySlot: Record<string, string> = {};
	const byResolvedPath = new Map<string, string>();
	const slots: readonly (readonly [string, string])[] = [
		["countMatrix", params.inputs.countMatrix],
		["sampleDesign", params.inputs.sampleDesign],
	];
	for (const [slot, rawPath] of slots) {
		const hashed = await tryResolveAndHashTrustedFile(trustedCwd, rawPath);
		if (hashed) {
			bySlot[slot] = hashed.digest;
			byResolvedPath.set(hashed.resolvedPath, hashed.digest);
		}
	}
	return { bySlot, byResolvedPath };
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

function matchFrozenPlanSha256(plan: Record<string, unknown>, declared: string): string | undefined {
	const { planSha256: _sha, ...bodyWithTimestamp } = plan;
	const { frozenAt: _at, ...canonicalBody } = bodyWithTimestamp;
	const canonical = digestJson(canonicalBody, PLAN_DIGEST_OPTS);
	if (declared === canonical) return canonical;
	if (typeof plan.frozenAt === "string" && plan.frozenAt.trim()) {
		const legacy = digestJson(bodyWithTimestamp, PLAN_DIGEST_OPTS);
		if (declared === legacy) return legacy;
	}
	return undefined;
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
	actual: ActualExecutionInputs,
): Promise<string | undefined> {
	for (const [key, expectedRaw] of Object.entries(declared)) {
		if (typeof expectedRaw !== "string" || !SHA256_RE.test(expectedRaw)) {
			return "input-digest-mismatch";
		}
		const expected = expectedRaw.toLowerCase();
		if (INPUT_SLOT_KEYS.has(key)) {
			if (actual.bySlot[key] !== expected) return "input-digest-mismatch";
			continue;
		}
		let resolvedDeclaredPath: string;
		try {
			resolvedDeclaredPath = await resolveTrustedPath(trustedCwd, key, "input", "trusted project directory");
		} catch {
			return "input-path-mismatch";
		}
		const actualDigest = actual.byResolvedPath.get(resolvedDeclaredPath);
		if (actualDigest === undefined) return "input-path-mismatch";
		if (actualDigest !== expected) return "input-digest-mismatch";
	}
	return undefined;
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
	const actualInputs = await collectActualInputs(trustedCwd, params);
	const inputDigests = actualInputs.bySlot;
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
	const matchedSha = matchFrozenPlanSha256(plan, plan.planSha256.toLowerCase());
	if (!matchedSha) {
		return exploratoryResult("frozen-plan-tampered", inputDigests);
	}
	if (params.planSha256 && params.planSha256.toLowerCase() !== matchedSha) {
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
		const mismatchReason = await verifyDeclaredInputDigests(
			trustedCwd,
			plan.inputDigests as Record<string, unknown>,
			actualInputs,
		);
		if (mismatchReason) return exploratoryResult(mismatchReason, inputDigests);
	}
	const relPlanPath = relative(trustedCwd, resolvedPlanPath).split(sep).join("/");
	return {
		bound: true,
		preregistered: true,
		executionMode: "preregistered",
		frozenPlanPath: relPlanPath,
		planSha256: matchedSha,
		...(planHypothesisId ? { hypothesisId: planHypothesisId } : {}),
		inputDigests,
	};
}
