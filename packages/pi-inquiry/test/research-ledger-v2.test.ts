import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SessionLiteratureCache } from "../src/citation-grounding.js";
import { computeTrackedFileDigest, evaluateLedgerFreshness } from "../src/research-ledger-freshness.js";
import { researchLedgerParameters } from "../src/research-ledger-params.js";
import { DRIFT_GUARD_LINE, formatResearchLedgerContext } from "../src/research-ledger-read.js";
import { applyHumanReview, applyScopeWaiver } from "../src/research-ledger-scope.js";
import {
	clearResearchLedgerCache,
	mutateResearchLedger,
	readResearchLedger,
	resolveResearchLedgerPath,
} from "../src/research-ledger-store.js";
import { createResearchLedgerTool } from "../src/research-ledger-tool.js";

function createFakePi() {
	const emitted: Array<{ topic: string; payload: unknown }> = [];
	const pi = {
		events: {
			on: () => () => undefined,
			emit(topic: string, payload: unknown) {
				emitted.push({ topic, payload });
			},
		},
	} as unknown as ExtensionAPI;
	return { pi, emitted };
}

function fakeCtx(cwd: string, trusted = true): ExtensionToolContext {
	return {
		cwd,
		isProjectTrusted: () => trusted,
		sessionManager: { getSessionId: () => "sess-v2-1" },
	} as unknown as ExtensionToolContext;
}

const testEnv = { workspaceDir: "" };

beforeEach(() => {
	clearResearchLedgerCache();
	testEnv.workspaceDir = mkdtempSync(join(tmpdir(), "pi-inquiry-v2-"));
});

afterEach(() => {
	clearResearchLedgerCache();
	rmSync(testEnv.workspaceDir, { recursive: true, force: true });
});

async function seedScopedFinding(dir: string) {
	mkdirSync(join(dir, "00_raw_data"), { recursive: true });
	mkdirSync(join(dir, "results"), { recursive: true });
	writeFileSync(join(dir, "00_raw_data/metadata.csv"), "sample,group\nS1,A\nS2,B\n");
	writeFileSync(join(dir, "results/deg.csv"), "gene,log2FC,padj\nG1,2.3,0.001\n");
	const { pi } = createFakePi();
	const tool = createResearchLedgerTool({ pi, sessionCache: new SessionLiteratureCache() });
	const ctx = fakeCtx(dir);
	await tool.execute(
		"s1",
		{ action: "set_scope", cohortLabel: "Full cohort v1", comparisonSpec: "A vs B" },
		undefined,
		undefined,
		ctx,
	);
	await tool.execute(
		"f1",
		{
			action: "record_finding",
			claim: "Gene G1 is upregulated",
			verdictClass: "exploratory",
			inputPaths: ["results/deg.csv"],
		},
		undefined,
		undefined,
		ctx,
	);
	await mutateResearchLedger(dir, (cur) =>
		applyHumanReview(dir, cur, { findingId: "F001", dataVerified: true, note: "Checked deg.csv" }).then(
			({ ledger, finding }) => ({ ledger, result: finding }),
		),
	);
	return { tool, ctx };
}

it("T3a: detects orthogonal fresh vs scope_drift, invalidates human review, and emits DRIFT_GUARD", async () => {
	const dir = testEnv.workspaceDir;
	const { tool, ctx } = await seedScopedFinding(dir);
	const alignedLedger = await readResearchLedger(dir);
	const alignedReport = await evaluateLedgerFreshness(dir, alignedLedger);
	expect(alignedReport.freshnessByFindingId.F001?.fileFreshness).toBe("fresh");
	expect(alignedReport.freshnessByFindingId.F001?.scopeStatus).toBe("aligned");
	expect(alignedReport.humanReviewValidityByFindingId.F001).toBe("current");

	writeFileSync(join(dir, "00_raw_data/metadata.csv"), "sample,group\nS1,A\nS2,B\nS3,A\n");
	const diskDrift = await evaluateLedgerFreshness(dir, alignedLedger);
	expect(diskDrift.pendingScopeChange?.changedFiles).toContain("00_raw_data/metadata.csv");
	expect(diskDrift.freshnessByFindingId.F001?.fileFreshness).toBe("fresh");
	expect(diskDrift.freshnessByFindingId.F001?.scopeStatus).toBe("scope_drift");
	expect(diskDrift.humanReviewValidityByFindingId.F001).toBe("needs_recheck_scope");

	const s2 = (await tool.execute(
		"s2",
		{ action: "set_scope", cohortLabel: "Paired cohort v2", updatedReason: "Added S3" },
		undefined,
		undefined,
		ctx,
	)) as {
		details: { activeScope: { scopeVersion: number }; driftWarnings: string[] };
	};
	expect(s2.details.activeScope.scopeVersion).toBe(2);
	expect(s2.details.driftWarnings.some((w) => w.includes("SCOPE_DRIFT"))).toBe(true);

	const v2Ledger = await readResearchLedger(dir);
	const v2Report = await evaluateLedgerFreshness(dir, v2Ledger);
	expect(v2Report.freshnessByFindingId.F001?.fileFreshness).toBe("fresh");
	expect(v2Report.freshnessByFindingId.F001?.scopeStatus).toBe("scope_drift");
	const contextText = formatResearchLedgerContext(v2Ledger, 1200, v2Report);
	expect(contextText).toContain("SCOPE_DRIFT v1->v2");
	expect(contextText).toContain(DRIFT_GUARD_LINE);
});

it("T3b: human waiver silences v2 drift, re-triggers on v3, and tracks STALE_FILE + needs_recheck_both", async () => {
	const dir = testEnv.workspaceDir;
	const { tool, ctx } = await seedScopedFinding(dir);
	await tool.execute(
		"s2",
		{ action: "set_scope", cohortLabel: "Paired cohort v2" },
		undefined,
		undefined,
		ctx,
	);

	await mutateResearchLedger(dir, (cur) => {
		const { ledger, finding } = applyScopeWaiver(cur, {
			findingId: "F001",
			reason: "G1 effect still holds in paired subset",
		});
		return { ledger, result: finding };
	});
	const waivedReport = await evaluateLedgerFreshness(dir, await readResearchLedger(dir));
	expect(waivedReport.freshnessByFindingId.F001?.scopeStatus).toBe("waived");

	await tool.execute(
		"s3",
		{ action: "set_scope", cohortLabel: "Filtered cohort v3" },
		undefined,
		undefined,
		ctx,
	);
	const v3Report = await evaluateLedgerFreshness(dir, await readResearchLedger(dir));
	expect(v3Report.freshnessByFindingId.F001?.scopeStatus).toBe("scope_drift");

	writeFileSync(join(dir, "results/deg.csv"), "gene,log2FC,padj\nG1,0.1,0.85\n");
	const bothReport = await evaluateLedgerFreshness(dir, await readResearchLedger(dir));
	expect(bothReport.freshnessByFindingId.F001?.fileFreshness).toBe("stale_file");
	expect(bothReport.humanReviewValidityByFindingId.F001).toBe("needs_recheck_both");
	expect(formatResearchLedgerContext(await readResearchLedger(dir), 1200, bothReport)).toContain(
		"STALE_FILE: results/deg.csv",
	);
});

it("T4: computes 50 MiB bounded_header digest in < 20ms and detects tail-byte mutation", async () => {
	const dir = testEnv.workspaceDir;
	mkdirSync(join(dir, "data"), { recursive: true });
	const bigFile = join(dir, "data/reads.fastq.gz");
	const sizeBytes = 50 * 1024 * 1024;
	const fd = openSync(bigFile, "w+");
	try {
		writeSync(fd, Buffer.from("HEAD_HEADER_BYTES"), 0, 17, 0);
		writeSync(fd, Buffer.from("TAIL_FOOTER_V1"), 0, 14, sizeBytes - 14);
	} finally {
		closeSync(fd);
	}

	const startMs = performance.now();
	const first = await computeTrackedFileDigest(dir, "data/reads.fastq.gz", "input_data");
	const elapsedMs = performance.now() - startMs;

	expect(first).not.toBeNull();
	expect(first?.mode).toBe("bounded_header");
	expect(first?.sizeBytes).toBe(sizeBytes);
	expect(elapsedMs).toBeLessThan(20);

	// Mutate only the last byte at 50 MiB
	const fd2 = openSync(bigFile, "r+");
	try {
		writeSync(fd2, Buffer.from("2"), 0, 1, sizeBytes - 1);
	} finally {
		closeSync(fd2);
	}
	const second = await computeTrackedFileDigest(dir, "data/reads.fastq.gz", "input_data");
	expect(second?.mode).toBe("bounded_header");
	expect(second?.digest).not.toBe(first?.digest);
});

it("T5a: enforces privilege separation and strips forged human/artifact/domain fields", async () => {
	const props = researchLedgerParameters.properties as Record<string, unknown>;
	expect(props.humanReview).toBeUndefined();
	expect(props.scopeWaiver).toBeUndefined();
	expect(props.artifact).toBeUndefined();

	const { pi } = createFakePi();
	const tool = createResearchLedgerTool({ pi, sessionCache: new SessionLiteratureCache() });
	const res = (await tool.execute(
		"priv-1",
		{
			action: "record_finding",
			claim: "Claim without files or null check",
			verdictClass: "supported",
			artifact: "verified",
			domainCheck: "signal",
			explanation: "proven",
			facts: { artifact: "verified", execution: "passed", domainCheck: "signal", explanation: "verified" },
			humanReview: { dataVerified: true, interpretationEndorsed: true },
			scopeWaiver: { forScopeVersion: 1, reason: "self-waive", waivedBy: "human" },
		},
		undefined,
		undefined,
		fakeCtx(testEnv.workspaceDir),
	)) as {
		details: {
			finding: {
				humanReview?: unknown;
				scopeWaiver?: unknown;
				facts: { execution: string; artifact: string; domainCheck: string; explanation: string };
			};
			privilegeWarnings?: string[];
		};
	};

	expect(res.details.finding.humanReview).toBeUndefined();
	expect(res.details.finding.scopeWaiver).toBeUndefined();
	expect(res.details.finding.facts).toEqual({
		execution: "unknown",
		artifact: "unverified",
		domainCheck: "untested",
		explanation: "draft",
	});
	expect((res.details.privilegeWarnings ?? []).length).toBeGreaterThanOrEqual(4);
});

it("T5b: promotes domainCheck to signal only after a verified passed null check", async () => {
	const { pi } = createFakePi();
	const tool = createResearchLedgerTool({ pi, sessionCache: new SessionLiteratureCache() });
	const ctx = fakeCtx(testEnv.workspaceDir);
	await tool.execute(
		"nc-1",
		{
			action: "record_null_check",
			independentUnit: "n=8 patients",
			method: "permutation",
			permutations: 100,
			empiricalP: 0.01,
			passed: true,
		},
		undefined,
		undefined,
		ctx,
	);
	const res = (await tool.execute(
		"priv-2",
		{
			action: "record_finding",
			claim: "Signal backed by passed null check",
			verdictClass: "supported",
			explanation: "caveated",
		},
		undefined,
		undefined,
		ctx,
	)) as { details: { finding: { facts: { domainCheck: string; explanation: string } } } };
	expect(res.details.finding.facts.domainCheck).toBe("signal");
	expect(res.details.finding.facts.explanation).toBe("caveated");
});

it("loads legacy schemaVersion 1 ledgers losslessly and upgrades cleanly on write", async () => {
	const dir = testEnv.workspaceDir;
	const ledgerPath = resolveResearchLedgerPath(dir);
	mkdirSync(join(dir, ".pi/drone/inquiry"), { recursive: true });
	const v1Ledger = {
		schemaVersion: 1,
		projectDir: dir,
		currentVerdict: "not_tested",
		hypotheses: [
			{
				id: "H001",
				statement: "Legacy hypothesis",
				status: "testing",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		],
		findings: [
			{
				id: "F001",
				claim: "Legacy finding",
				verdictClass: "exploratory",
				citations: [],
				createdAt: "2026-01-01T00:00:00.000Z",
			},
		],
		nullChecks: [],
		auditMeta: { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
	};
	writeFileSync(ledgerPath, JSON.stringify(v1Ledger, null, 2));

	const loaded = await readResearchLedger(dir);
	expect(loaded?.schemaVersion).toBe(1);
	expect(loaded?.hypotheses[0]?.statement).toBe("Legacy hypothesis");
	expect(loaded?.findings[0]?.claim).toBe("Legacy finding");

	const report = await evaluateLedgerFreshness(dir, loaded);
	expect(report.freshnessByFindingId.F001?.fileFreshness).toBe("untracked");
	expect(report.freshnessByFindingId.F001?.scopeStatus).toBe("unscoped");

	const { pi } = createFakePi();
	const tool = createResearchLedgerTool({ pi, sessionCache: new SessionLiteratureCache() });
	await tool.execute(
		"up-1",
		{ action: "set_scope", cohortLabel: "Upgraded cohort" },
		undefined,
		undefined,
		fakeCtx(dir),
	);
	const upgraded = await readResearchLedger(dir);
	expect(upgraded?.schemaVersion).toBe(2);
	expect(upgraded?.hypotheses).toHaveLength(1);
	expect(upgraded?.findings).toHaveLength(1);
	expect(upgraded?.activeScope?.scopeVersion).toBe(1);
});
