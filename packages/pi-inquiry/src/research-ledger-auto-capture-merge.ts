import { deriveArtifactFactStatus, resolveEvidenceFourFacts } from "./research-ledger-facts.js";
import type {
	ExecutionFactStatus,
	NullCheckRecord,
	ResearchFinding,
	ResearchLedger,
	ResearchLedgerVerdict,
	TrackedFileDigest,
	TrackedFileRole,
} from "./research-ledger-schema.js";
import { createFindingScopeStamp } from "./research-ledger-scope.js";
import { nextLedgerId } from "./research-ledger-store.js";

export interface SubagentSignal {
	readonly scientificVerdict: ResearchLedgerVerdict;
	readonly nullPassed?: boolean;
	readonly permutations?: number;
	readonly empiricalP?: number;
	readonly independentUnit?: string;
	readonly method?: string;
	readonly summary?: string;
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
		const exec =
			f.facts?.execution && f.facts.execution !== "unknown" && f.facts.execution !== "not_run"
				? f.facts.execution
				: (snap.executionStatus ?? f.facts?.execution ?? "unknown");
		const artifact =
			merged.length > 0
				? deriveArtifactFactStatus(fileFreshness === "missing_file" ? "missing_file" : "fresh", true)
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
	const currentVerdict =
		snap.subagent && current.currentVerdict === "not_tested"
			? snap.subagent.scientificVerdict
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
