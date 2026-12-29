import { deriveArtifactFactStatus, resolveEvidenceFourFacts } from "./research-ledger-facts.js";
import {
	type ExecutionFactStatus,
	isPlainObject,
	type NullCheckRecord,
	ownProp,
	type ResearchFinding,
	type ResearchLedger,
	type ResearchLedgerVerdict,
	type TrackedFileDigest,
	type TrackedFileRole,
} from "./research-ledger-schema.js";
import { createFindingScopeStamp } from "./research-ledger-scope.js";
import { nextLedgerId } from "./research-ledger-store.js";

const TRUSTED_VERDICT_BOTS = new Set(["analysis", "review"]);

export interface SubagentSignal {
	readonly scientificVerdict: ResearchLedgerVerdict;
	readonly canPromoteVerdict?: boolean;
	readonly nullPassed?: boolean;
	readonly permutations?: number;
	readonly empiricalP?: number;
	readonly independentUnit?: string;
	readonly method?: string;
	readonly mdeSummary?: string;
	readonly summary?: string;
}

export function parseBotSignalPayload(
	payload: Record<string, unknown>,
	strictReceipt: boolean,
): { readonly signal: SubagentSignal; readonly artifacts: unknown } | null {
	const v = ownProp(payload, "scientificVerdict");
	if (v !== "signal_detected" && v !== "no_signal_detected" && v !== "not_tested") return null;
	const rawNc = ownProp(payload, "nullComparison");
	const nc = isPlainObject(rawNc) ? rawNc : undefined;
	const rawUnit = (nc ? ownProp(nc, "independentUnit") : undefined) ?? ownProp(payload, "independentUnit");
	const rawPerms = nc ? ownProp(nc, "permutations") : undefined;
	const permutations =
		typeof rawPerms === "number" && Number.isSafeInteger(rawPerms) && rawPerms >= 0 ? rawPerms : undefined;
	const rawEmpP = nc ? ownProp(nc, "empiricalP") : undefined;
	const empiricalP =
		typeof rawEmpP === "number" && Number.isFinite(rawEmpP) && rawEmpP >= 0 && rawEmpP <= 1
			? rawEmpP
			: undefined;
	const rawPassed = nc ? ownProp(nc, "passed") : undefined;
	const nullPassed = typeof rawPassed === "boolean" ? rawPassed : undefined;
	const rawEnv = ownProp(payload, "envelope");
	const envelope = isPlainObject(rawEnv) ? rawEnv : undefined;
	const canonicalFrom = ownProp(payload, "from") ?? (envelope ? ownProp(envelope, "from") : undefined);
	const rawRole =
		canonicalFrom !== undefined
			? canonicalFrom
			: (ownProp(payload, "botId") ??
				ownProp(payload, "botName") ??
				ownProp(payload, "role") ??
				(envelope ? (ownProp(envelope, "botId") ?? ownProp(envelope, "role")) : undefined));
	const trustedRole = typeof rawRole === "string" && TRUSTED_VERDICT_BOTS.has(rawRole.trim().toLowerCase());
	const gatesPassed =
		trustedRole && ownProp(payload, "outcome") === "succeeded" && ownProp(payload, "verdict") === "pass";
	const canPromoteVerdict =
		gatesPassed && ((v === "signal_detected" && nullPassed === true) || v === "no_signal_detected");
	void strictReceipt;
	const rawMethod = nc ? ownProp(nc, "method") : undefined;
	const rawMde = nc ? ownProp(nc, "mdeSummary") : undefined;
	const rawSummary = ownProp(payload, "summary");
	const rawArtifacts = ownProp(payload, "artifacts");
	return {
		signal: {
			scientificVerdict: v,
			canPromoteVerdict,
			...(nullPassed !== undefined ? { nullPassed } : {}),
			...(permutations !== undefined ? { permutations } : {}),
			...(empiricalP !== undefined ? { empiricalP } : {}),
			...(typeof rawUnit === "string" ? { independentUnit: rawUnit } : {}),
			...(typeof rawMethod === "string" ? { method: rawMethod } : {}),
			...(typeof rawMde === "string" ? { mdeSummary: rawMde } : {}),
			...(typeof rawSummary === "string" ? { summary: rawSummary } : {}),
		},
		artifacts: Array.isArray(rawArtifacts)
			? rawArtifacts
			: envelope
				? ownProp(envelope, "artifacts")
				: undefined,
	};
}

export interface TurnCaptureState {
	hasSignal: boolean;
	explicitFindingId: string | null;
	executionStatus: ExecutionFactStatus | null;
	readonly scripts: Map<string, ExecutionFactStatus>;
	readonly outputs: Map<string, TrackedFileRole>;
	readonly metrics: Set<string>;
	subagent: SubagentSignal | null;
}

function mergeTracked(
	existing: readonly TrackedFileDigest[] | undefined,
	incoming: readonly TrackedFileDigest[],
): readonly TrackedFileDigest[] {
	const map = new Map<string, TrackedFileDigest>();
	for (const item of existing ?? []) map.set(item.path, item);
	for (const item of incoming) map.set(item.path, item);
	return [...map.values()];
}

function resolveExplicitExecution(
	existing: ExecutionFactStatus | undefined,
	scriptPaths: readonly string[] | undefined,
	snapScripts: ReadonlyMap<string, ExecutionFactStatus>,
): ExecutionFactStatus {
	if (!scriptPaths || scriptPaths.length === 0) return existing ?? "unknown";
	let sawPassed = false;
	for (const p of scriptPaths) {
		const st = snapScripts.get(p);
		if (st === "failed") return "failed";
		if (st === "passed") sawPassed = true;
	}
	if (existing === "failed") return "failed";
	if (sawPassed) return "passed";
	return existing ?? "unknown";
}

export function enrichExplicitFinding(
	current: ResearchLedger,
	snap: TurnCaptureState,
	trackedFiles: readonly TrackedFileDigest[],
	fileFreshness: "fresh" | "missing_file" | "untracked",
	now: string,
	sessionId: string,
): { readonly ledger: ResearchLedger; readonly result: null } {
	const findings = current.findings.map((f) => {
		if (f.id !== snap.explicitFindingId) return f;
		const merged = mergeTracked(f.trackedFiles, trackedFiles);
		const exec = resolveExplicitExecution(f.facts?.execution, f.scriptPaths, snap.scripts);
		const artifact =
			f.facts?.artifact === "missing" || fileFreshness === "missing_file"
				? "missing"
				: merged.length > 0
					? deriveArtifactFactStatus("fresh", true)
					: (f.facts?.artifact ?? "unverified");
		return {
			...f,
			...(merged.length > 0 ? { trackedFiles: merged } : {}),
			facts: {
				execution: exec,
				artifact,
				domainCheck: f.facts?.domainCheck ?? "untested",
				explanation: f.facts?.explanation ?? "draft",
			},
		};
	});
	return {
		ledger: {
			...current,
			schemaVersion: 2,
			findings,
			auditMeta: { ...current.auditMeta, updatedAt: now, lastSessionId: sessionId },
		},
		result: null,
	};
}

function buildSubagentNullCheck(snap: TurnCaptureState, existing: readonly NullCheckRecord[], now: string) {
	if (snap.subagent?.nullPassed === undefined) return existing;
	const nc: NullCheckRecord = {
		id: nextLedgerId(
			"N",
			existing.map((n) => n.id),
		),
		independentUnit: snap.subagent.independentUnit ?? "subagent_reported",
		method: snap.subagent.method ?? "subagent_null_comparison",
		permutations: snap.subagent.permutations ?? 0,
		...(snap.subagent.empiricalP !== undefined ? { empiricalP: snap.subagent.empiricalP } : {}),
		...(snap.subagent.mdeSummary ? { mdeSummary: snap.subagent.mdeSummary } : {}),
		passed: snap.subagent.nullPassed,
		recordedAt: now,
	};
	return [...existing, nc];
}

function buildAutoClaim(
	snap: TurnCaptureState,
	trackedFiles: readonly TrackedFileDigest[],
	metricsStr: string,
): string {
	const raw =
		snap.subagent?.summary?.trim() ||
		(trackedFiles.length > 0
			? `Auto-captured analysis outputs: ${trackedFiles
					.map((f) => f.path)
					.slice(0, 4)
					.join(", ")}`
			: metricsStr
				? `Auto-captured statistical run (${metricsStr})`
				: "Auto-captured verified literature/analysis turn");
	return raw.slice(0, 800);
}

export function upsertAutoDraftFinding(
	current: ResearchLedger,
	snap: TurnCaptureState,
	autoCaptureKey: string,
	trackedFiles: readonly TrackedFileDigest[],
	fileFreshness: "fresh" | "missing_file" | "untracked",
	now: string,
	sessionId: string,
): { readonly ledger: ResearchLedger; readonly result: null } {
	const nullChecks = buildSubagentNullCheck(snap, current.nullChecks, now);
	const scriptPaths = [...snap.scripts.keys()];
	const figurePaths = [...snap.outputs.entries()].filter(([, r]) => r === "figure").map(([p]) => p);
	const metricsStr = [...snap.metrics].slice(0, 4).join("; ");
	const facts = resolveEvidenceFourFacts({
		...(snap.executionStatus ? { verifiedExecution: snap.executionStatus } : {}),
		fileFreshness,
		hasTrackedFiles: trackedFiles.length > 0,
		...(snap.subagent ? { scientificVerdict: snap.subagent.scientificVerdict } : {}),
		nullChecks,
		explanation: "deferred",
	});
	const idx = current.findings.findIndex((f) => f.autoCaptureKey === autoCaptureKey);
	const prev = idx >= 0 ? (current.findings[idx] as ResearchFinding) : undefined;
	const draft: ResearchFinding = {
		id: prev
			? prev.id
			: nextLedgerId(
					"F",
					current.findings.map((f) => f.id),
				),
		claim: buildAutoClaim(snap, trackedFiles, metricsStr),
		verdictClass: "exploratory",
		...(metricsStr ? { statisticalSummary: metricsStr.slice(0, 500) } : {}),
		...(scriptPaths.length > 0 ? { scriptPaths } : {}),
		...(figurePaths.length > 0 ? { figurePaths } : {}),
		citations: [],
		createdAt: prev ? prev.createdAt : now,
		origin: "auto_capture",
		autoCaptureKey,
		...(trackedFiles.length > 0 ? { trackedFiles } : {}),
		...(current.activeScope ? { scopeStamp: createFindingScopeStamp(current.activeScope, now) } : {}),
		facts,
	};
	const findings =
		idx >= 0 ? current.findings.map((f, i) => (i === idx ? draft : f)) : [...current.findings, draft];
	const sub = snap.subagent;
	const currentVerdict =
		sub &&
		current.currentVerdict === "not_tested" &&
		sub.canPromoteVerdict === true &&
		(sub.scientificVerdict === "signal_detected" || sub.scientificVerdict === "no_signal_detected")
			? sub.scientificVerdict
			: current.currentVerdict;
	return {
		ledger: {
			...current,
			schemaVersion: 2,
			currentVerdict,
			findings,
			nullChecks,
			auditMeta: { ...current.auditMeta, updatedAt: now, lastSessionId: sessionId },
		},
		result: null,
	};
}
