import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	applyMergeProposalAtomic,
	listArchiveEntries,
	listPendingMemoryProposals,
	MEMORY_ACTIVITY_TOPIC,
	readMemory,
	restoreArchiveEntry,
	runSleepHygiene,
	saveMemoryAsUser,
	toggleMemoryLock,
	upsertCoreProfile,
	validateConsolidationPlan,
} from "../src/lib.js";
import { contentHash } from "../src/memory/entries.js";
import { registerObservations } from "../src/memory/observations.js";
import { renderMemoryBulkSnapshot } from "../src/memory/prompt.js";
import { createMemoryPromptCache } from "../src/memory/prompt-freeze.js";
import { openMemoryLayer } from "../src/memory/store.js";
import { makeMemorySaveTool } from "../src/memory/tool.js";
import { memoryHost, tempDir } from "./memory-helpers.mjs";

const cleanup: Array<() => void> = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()?.();
});

async function makeProjectHost() {
	const h = await memoryHost();
	cleanup.push(h.cleanup);
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	await h.start();
	return h;
}

it("Prefix Freeze: renders Core Profile and stays byte-identical across mid-session user edits until reset()", async () => {
	const h = await makeProjectHost();
	const projLoc = { layer: "project" as const, projectPath: h.project };
	const globalLoc = { layer: "global" as const, globalDir: h.global };
	upsertCoreProfile(globalLoc, { category: "style", text: "Use Arial 8pt in all figures", locked: true });
	upsertCoreProfile(projLoc, { category: "compute", text: "Submit jobs to hpc-gpu" });

	const snap = renderMemoryBulkSnapshot(h.project, h.global, null);
	expect(snap.text).toContain("## Core Profile (2 items)");
	expect(snap.text).toContain("[compute] Submit jobs to hpc-gpu");
	expect(snap.text).toContain("[style, locked] Use Arial 8pt in all figures");

	const cache = createMemoryPromptCache();
	const turn0 = cache.resolve({
		sessionId: "s1",
		cwd: h.project,
		globalDir: h.global,
		identity: null,
		trusted: true,
	});
	upsertCoreProfile(projLoc, { category: "rule", text: "New mid-session rule" });
	saveMemoryAsUser(projLoc, { type: "user", name: "Extra", body: "Mid-session Layer 1" });
	expect(
		cache.resolve({ sessionId: "s1", cwd: h.project, globalDir: h.global, identity: null, trusted: true }),
	).toBe(turn0);

	cache.reset("s1");
	const afterCompact = cache.resolve({
		sessionId: "s1",
		cwd: h.project,
		globalDir: h.global,
		identity: null,
		trusted: true,
	});
	expect(afterCompact).toContain("New mid-session rule");
});

function createObsHarness(cwd: string, globalDir: string, getDraft: () => Record<string, string>) {
	const listeners = new Map<string, Array<(e: unknown, ctx: unknown) => Promise<void> | void>>();
	const busListeners = new Map<string, Array<(p: unknown) => void>>();
	const branch: Array<Record<string, unknown>> = [{ id: "leaf-1", type: "message" }];
	const emit = (topic: string, payload: Record<string, unknown>) => {
		if (topic === "pi-fastbrain:decide/v1") {
			(payload.answer as (p: Promise<unknown>) => void)?.(
				Promise.resolve({ traceId: "gate-1", source: "model", verdicts: { worthMemory: { value: true } } }),
			);
		}
		for (const fn of busListeners.get(topic) ?? []) fn(payload);
	};
	const pi = {
		on: (ev: string, fn: (e: unknown, ctx: unknown) => void) => {
			listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
			return () => undefined;
		},
		events: {
			on: (topic: string, fn: (p: unknown) => void) => {
				busListeners.set(topic, [...(busListeners.get(topic) ?? []), fn]);
				return () => undefined;
			},
			emit,
		},
		getSettings: () => ({ "pi-core": { summaryModel: "openai/gpt-4o-mini", globalMemoryDir: globalDir } }),
		appendEntry: (customType: string, data: unknown) =>
			branch.push({ id: `e-${branch.length + 1}`, type: "custom", customType, data }),
		registerCommand: () => undefined,
	};
	const ctx = {
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "sess-w1a", getBranch: () => branch },
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id }),
			complete: vi.fn(async () => ({ stopReason: "stop", content: JSON.stringify(getDraft()) })),
		},
		ui: { notify: () => undefined, select: vi.fn() },
	};
	const fireTurn = async (userText: string) => {
		for (const fn of listeners.get("agent_end") ?? []) {
			await fn(
				{
					messages: [
						{ role: "user", content: userText },
						{ role: "assistant", content: "OK." },
					],
				},
				ctx,
			);
		}
		for (const fn of listeners.get("agent_settled") ?? []) await fn({ aborted: false }, ctx);
		await new Promise((r) => setTimeout(r, 50));
	};
	return { pi, branch, fireTurn };
}

it("Observations: auto-applies L1/L2 with activity event and stages L3 when touching locked rule", async () => {
	const root = await tempDir("pi-core-obs-w1a-");
	const cwd = join(root, "proj");
	let draft = {
		title: "Aligner choice",
		body: "Always align RNA-seq reads with STAR 2.7.",
		basis: "user-stated",
		quote: "Always align RNA-seq reads with STAR 2.7",
		type: "project",
		layer: "project",
	};
	const h = createObsHarness(cwd, join(root, "global"), () => draft);
	const activities: unknown[] = [];
	const callbacks: unknown[] = [];
	registerObservations(h.pi as never, { onAutoApplied: (ev) => callbacks.push(ev) });
	h.pi.events.on(MEMORY_ACTIVITY_TOPIC, (ev) => activities.push(ev));

	await h.fireTurn("Always align RNA-seq reads with STAR 2.7 in this project.");
	expect(activities).toHaveLength(1);
	expect(callbacks).toHaveLength(1);
	expect(activities[0]).toMatchObject({ riskTier: "L1_AUTO", origin: "auto_chat" });
	const file = (activities[0] as { affectedFiles: string[] }).affectedFiles[0];

	toggleMemoryLock({ layer: "project", projectPath: cwd }, file, true);
	draft = { ...draft, body: "Switch to HISAT2 instead.", quote: "Switch to HISAT2 instead" };
	await h.fireTurn("Switch to HISAT2 instead.");
	expect(activities).toHaveLength(1);
	expect(listPendingMemoryProposals(h.branch)).toHaveLength(1);
	expect(readMemory({ layer: "project", projectPath: cwd }, file).entry?.body).toContain("STAR 2.7");
});

it("Sleep Consolidation: validates Reply-Only consolidation plan schema", () => {
	const valid = new Set(["project_a.md"]);
	expect(() => validateConsolidationPlan({ bogus: [] }, valid)).toThrow(/unexpected key/i);
	expect(() =>
		validateConsolidationPlan(
			{
				supersedes: [
					{
						targetFile: "project_a.md",
						newName: "Bad",
						newBody: "sk-liveSecretToken1234567890",
						reason: "leak",
					},
				],
			},
			valid,
		),
	).toThrow(/credential/i);
});

it("Sleep Consolidation: auto-applies Reply-Only plan via PM-508 and blocks locked entries", async () => {
	const root = await tempDir("pi-core-sleep-w1a-");
	const loc = { layer: "global" as const, globalDir: join(root, "global") };
	const store = openMemoryLayer(loc);
	const a = store.save("bot:a", { type: "project", name: "Trim A", body: "Use fastp q20" });
	const b = store.save("bot:a", { type: "project", name: "Trim B", body: "Use fastp q20 and minlen 36" });
	const locked = store.save("user", {
		type: "feedback",
		name: "Locked rule",
		body: "Never drop outliers",
		locked: true,
	});
	const report = await runSleepHygiene({
		location: loc,
		force: true,
		consolidateSemantic: async (snapshot) => {
			expect(snapshot.untrustedData).toBe(true);
			return {
				merges: [
					{
						primaryFile: a.file,
						secondaryFiles: [b.file],
						mergedName: "Trim A",
						mergedBody: "Use fastp q20 and minlen 36",
						similarity: 0.97,
						reason: "Consolidate near-duplicate trimming rules",
					},
				],
				supersedes: [
					{ targetFile: locked.file, newName: "Locked rule", newBody: "Drop outliers", reason: "Override" },
				],
			};
		},
	});
	expect(report.undoGroupId).toMatch(/^ug_sleep_/);
	expect(report.autoApplied).toHaveLength(1);
	expect(report.conflicts?.[0]?.riskReason).toBe("touches_locked_rule");
	expect(readMemory(loc, locked.file).entry?.body).toBe("Never drop outliers");
	expect(readMemory(loc, b.file).entry).toBeNull();
	const archived = listArchiveEntries(store.dir, { undoGroupId: report.undoGroupId });
	expect(archived.some((row) => row.originalFile === b.file && row.reason === "consolidated")).toBe(true);
});

it("Sleep Merge: PM-508 applyMergeProposalAtomic records Layer 2 archive with undoGroupId", async () => {
	const root = await tempDir("pi-core-pm508-w1a-");
	const loc = { layer: "global" as const, globalDir: join(root, "global") };
	const store = openMemoryLayer(loc);
	const c1 = store.save("bot:a", { type: "user", name: "C1", body: "Content 1" });
	const c2 = store.save("bot:a", { type: "user", name: "C2", body: "Content 2" });
	const rawC1 = readFileSync(join(store.dir, c1.file), "utf8");
	const rawC2 = readFileSync(join(store.dir, c2.file), "utf8");
	const mergedRes = await applyMergeProposalAtomic({
		location: loc,
		undoGroupId: "ug_pm508_1",
		proposal: {
			id: "p_pm508",
			tier: "layer2",
			layer: "global",
			primaryFile: c1.file,
			secondaryFiles: [c2.file],
			minSimilarity: 0.96,
			maxSimilarity: 0.96,
			reason: "PM-508 test",
			baselineHashes: { [c1.file]: contentHash(rawC1), [c2.file]: contentHash(rawC2) },
			mergedEntry: { type: "user", name: "C1", description: "C1", body: "Content 1\nContent 2" },
		},
	});
	expect(mergedRes.archiveIds).toHaveLength(1);
	expect(mergedRes.undoGroupId).toBe("ug_pm508_1");
	const rest = restoreArchiveEntry(store.dir, mergedRes.archiveIds[0] ?? "");
	expect(rest.file).toBe(c2.file);
});
