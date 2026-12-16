import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildProposalResolutionKey,
	inferSuggestedLayer,
	inferSuggestedType,
	listMemories,
	listPendingMemoryProposals,
	listResolvedIdempotencyKeys,
	MEMORY_PROPOSAL_ENTRY,
	MEMORY_RESOLUTION_ENTRY,
	RESOLVED_PROPOSALS_FILE,
	readMemory,
	resolveMemoryProposal,
	saveMemoryAsUser,
} from "../src/lib.js";
import { parseProposalDraft } from "../src/memory/proposal-meta.js";
import { makeMemorySaveTool } from "../src/memory/tool.js";
import { memoryHost } from "./memory-helpers.mjs";

const cleanup = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()?.();
});

async function host() {
	const h = await memoryHost();
	cleanup.push(h.cleanup);
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	await h.start();
	return h;
}

const project = (h) => ({ layer: "project", projectPath: h.project });

describe("Stage 1: proposal suggestedType/suggestedLayer inference", () => {
	it("infers and parses suggestedType, suggestedLayer, and stable resolutionKey", () => {
		expect(
			inferSuggestedType({ name: "Cluster path", body: "Reference genome GRCh38 is at /data/ref/hg38.fa" }),
		).toBe("reference");
		expect(inferSuggestedType({ name: "Output style", body: "Always respond concisely in Chinese." })).toBe(
			"feedback",
		);
		expect(inferSuggestedLayer("feedback", { name: "Style", body: "Always use tables." })).toBe("global");
		expect(
			inferSuggestedLayer("feedback", { name: "Style", body: "In this project always use pytest." }),
		).toBe("project");

		const draft = parseProposalDraft(
			JSON.stringify({
				title: "Use concise Chinese replies",
				body: "Always answer in concise Chinese.",
				basis: "user-stated",
				quote: "以后请用简洁中文回答",
				type: "feedback",
				layer: "global",
			}),
			"以后请用简洁中文回答，谢谢",
		);
		expect(draft).toMatchObject({ suggestedType: "feedback", suggestedLayer: "global" });
		expect(draft?.resolutionKey).toMatch(/^rk_[0-9a-f]{24}$/u);

		const keyA = buildProposalResolutionKey({ name: "Title", body: "Line 1  Line 2", type: "feedback" });
		const keyB = buildProposalResolutionKey({ name: "  title ", body: "line 1 line 2", type: "feedback" });
		expect(keyA).toBe(keyB);
	});
});

describe("Stage 1: proposal idempotent resolution", () => {
	it("persists suggestedType and guarantees at-most-once write on double-click resolve", async () => {
		const h = await host();
		const branch = [
			{
				type: "custom",
				customType: MEMORY_PROPOSAL_ENTRY,
				data: {
					v: 1,
					traceId: "prop-1",
					gateTraceId: "gate-1",
					suggestedTitle: "Prefer concise Chinese",
					suggestedContent: "Always answer in concise Chinese.",
					suggestedType: "feedback",
					suggestedLayer: "global",
					resolutionKey: "rk_fixed_idempotency_key_1",
					basis: "user-stated",
					userQuote: "以后请用简洁中文",
				},
			},
		];
		const pending = listPendingMemoryProposals(branch);
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatchObject({
			suggestedType: "feedback",
			suggestedLayer: "global",
			resolutionKey: "rk_fixed_idempotency_key_1",
		});

		const emitted = [];
		const resolutions = [];
		const first = resolveMemoryProposal({
			proposal: pending[0],
			choice: "project",
			projectPath: h.project,
			events: { emit: (topic, payload) => emitted.push({ topic, payload }) },
			appendResolution: (entry) => resolutions.push(entry),
		});
		expect(first.idempotent).toBeUndefined();
		expect(first.outcomeEmitted).toBe(true);
		expect(first.saved?.file).toBe("feedback_prefer-concise-chinese.md");
		expect(readMemory(project(h), first.saved.file).entry?.type).toBe("feedback");

		const second = resolveMemoryProposal({
			proposal: pending[0],
			choice: "project",
			projectPath: h.project,
			events: { emit: (topic, payload) => emitted.push({ topic, payload }) },
			appendResolution: (entry) => resolutions.push(entry),
		});
		expect(second).toMatchObject({ idempotent: true, outcomeEmitted: false, saved: first.saved });
		expect(emitted).toHaveLength(1);
		expect(resolutions).toHaveLength(1);
		expect(listMemories(project(h)).entries).toHaveLength(1);
		expect(existsSync(join(listMemories(project(h)).dir, RESOLVED_PROPOSALS_FILE))).toBe(true);
	});
});

describe("Stage 1: proposal branch resolution key tracking", () => {
	it("tracks resolvedIdempotencyKeys in session branch and short-circuits duplicate resolve", async () => {
		const h = await host();
		const proposal = {
			traceId: "prop-2",
			gateTraceId: "gate-2",
			name: "Short circuit",
			body: "Body text",
			suggestedType: "project",
			resolutionKey: "rk_fixed_idempotency_key_2",
		};
		const branchAfter = [
			{
				type: "custom",
				customType: MEMORY_PROPOSAL_ENTRY,
				data: {
					v: 1,
					traceId: proposal.traceId,
					suggestedTitle: proposal.name,
					suggestedContent: proposal.body,
					resolutionKey: proposal.resolutionKey,
				},
			},
			{
				type: "custom",
				customType: MEMORY_RESOLUTION_ENTRY,
				data: {
					v: 1,
					traceId: proposal.traceId,
					choice: "project",
					resolutionKey: proposal.resolutionKey,
				},
			},
		];
		expect(listPendingMemoryProposals(branchAfter)).toEqual([]);
		const resolvedKeys = listResolvedIdempotencyKeys(branchAfter);
		expect(resolvedKeys.has(proposal.resolutionKey)).toBe(true);

		const duplicate = resolveMemoryProposal({
			proposal,
			choice: "discard",
			projectPath: h.project,
			resolvedIdempotencyKeys: resolvedKeys,
		});
		expect(duplicate).toMatchObject({ idempotent: true, outcomeEmitted: false });
	});
});

describe("Stage 1: .pi/pi-core/.gitignore auto-generation policy", () => {
	it("auto-generates .pi/pi-core/.gitignore on first project write with memory/, .history.jsonl, and *.lock", async () => {
		const h = await host();
		const gitignorePath = join(h.project, ".pi", "pi-core", ".gitignore");
		expect(existsSync(gitignorePath)).toBe(false);

		expect(listMemories(project(h)).entries).toEqual([]);
		expect(existsSync(gitignorePath)).toBe(false);

		saveMemoryAsUser(project(h), { type: "project", name: "Local note", body: "keep local" });
		expect(existsSync(gitignorePath)).toBe(true);
		const content = readFileSync(gitignorePath, "utf8");
		expect(content).toContain("memory/");
		expect(content).toContain(".history.jsonl");
		expect(content).toContain("*.lock");
	});

	it("preserves an existing custom .pi/pi-core/.gitignore byte-for-byte", async () => {
		const h = await host();
		const piCoreDir = join(h.project, ".pi", "pi-core");
		mkdirSync(piCoreDir, { recursive: true });
		const gitignorePath = join(piCoreDir, ".gitignore");
		const custom = "# team custom rules\n.history.jsonl\n*.lock\n";
		writeFileSync(gitignorePath, custom, "utf8");

		saveMemoryAsUser(project(h), { type: "project", name: "Shared rule", body: "commit memory" });
		expect(readFileSync(gitignorePath, "utf8")).toBe(custom);
	});

	it("never creates .gitignore in the global memory directory", async () => {
		const h = await host();
		const globalParent = join(h.project, "isolated-agent-dir");
		const globalDir = join(globalParent, "memories");
		const globalLoc = { layer: "global", globalDir };
		saveMemoryAsUser(globalLoc, { type: "user", name: "Global pref", body: "concise" });
		expect(existsSync(join(globalDir, ".gitignore"))).toBe(false);
		expect(existsSync(join(globalParent, ".gitignore"))).toBe(false);
	});
});
