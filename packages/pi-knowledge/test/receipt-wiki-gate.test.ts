import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { registerTurnObservers } from "../src/extension/knowledge-interface-delivery.js";
import type { KnowledgeSessionState } from "../src/extension/knowledge-interface-session.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-knowledge-receipt-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function buildSessionCurrent(
	cwd: string,
	options: { vaultSources: { path: string; hash: string }[]; hasCurrent?: boolean },
) {
	if (options.hasCurrent === false) return null;
	return {
		cwd: resolve(cwd),
		project: "proj-1",
		query: "TP53 pathway analysis",
		ticket: { id: "ticket-1" },
		binding: { depositMode: "vault" },
		service: { currentReadEvidence: vi.fn(async () => ({ sources: options.vaultSources })) },
	};
}

function createSessionHarness(
	cwd: string,
	options: {
		mode: "automatic" | "strict";
		vaultSources: { path: string; hash: string }[];
		hasCurrent?: boolean;
	},
) {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const stageWikiUpdate = vi.fn(async (_svc, _ticket, _cwd, input) => ({
		id: "prop-1",
		path: input.path,
		status: options.mode === "automatic" ? "applied" : "pending",
	}));
	const requestWikiReviewUi = vi.fn();
	const session = {
		pi: {
			on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
		},
		readOnly: false,
		toolInputs: new Map(),
		explicitTopicProposal: false,
		explainerArchived: false,
		deliveryFooter: "",
		bootstrapLines: [],
		current: buildSessionCurrent(cwd, options),
		specialists: { goal: () => "research", run: vi.fn(async () => ({ status: "skipped" })) },
		api: {
			noteKnowledgeOperation: vi.fn(),
			notifyKnowledgeUi: vi.fn(),
			invalidateKnowledgeUi: vi.fn(),
			requestWikiReviewUi,
			listWikiProposals: vi.fn(async () => ({ items: [] })),
			stageWikiUpdate,
			mergeWikiProposal: vi.fn(),
			deliveryContract: vi.fn(() => false),
		},
	} as unknown as KnowledgeSessionState;
	registerTurnObservers(session);
	const fireEnd = async (event: unknown) => {
		for (const fn of handlers.get("tool_execution_end") ?? []) await fn(event, { cwd, sessionId: "sess-1" });
	};
	return { session, fireEnd, stageWikiUpdate, requestWikiReviewUi };
}

it("never lets raw bash output enter Wiki", async () => {
	const cwd = await makeTempDir();
	const h = createSessionHarness(cwd, {
		mode: "automatic",
		vaultSources: [{ path: "papers/tp53.md", hash: sha256("paper") }],
	});

	await h.fireEnd({
		toolName: "bash",
		toolCallId: "bash-1",
		isError: false,
		result: { details: { stdout: "TP53 is upregulated 2.4x" } },
	});

	expect(h.stageWikiUpdate).not.toHaveBeenCalled();
});

it("auto-applies verified research_deposit_research_note under automatic mode and stages pending under strict mode", async () => {
	const cwd = await makeTempDir();
	await mkdir(join(cwd, ".pi/research-notes"), { recursive: true });
	const noteBody =
		"# TP53 Pathway Findings\n\nTP53 activation induces CDKN1A across treated cohorts in replicated DESeq2 runs with consistent effect size.\n\n## Sources\n- [TP53 Paper](papers/tp53.md)\n";
	await writeFile(join(cwd, ".pi/research-notes/tp53-findings.md"), noteBody, "utf8");
	const paperHash = sha256("paper-content");
	const noteHash = sha256(noteBody);

	const event = {
		toolName: "research_deposit_research_note",
		toolCallId: "dep-1",
		isError: false,
		result: {
			details: {
				status: "written",
				path: ".pi/research-notes/tp53-findings.md",
				slug: "tp53-findings",
				note_sha256: noteHash,
				delivery_receipt: {
					sources: [{ path: "papers/tp53.md", sha256: paperHash }],
				},
			},
		},
	};

	const autoHarness = createSessionHarness(cwd, {
		mode: "automatic",
		vaultSources: [{ path: "papers/tp53.md", hash: paperHash }],
	});
	await autoHarness.fireEnd(event);
	expect(autoHarness.stageWikiUpdate).toHaveBeenCalledTimes(1);
	expect(autoHarness.requestWikiReviewUi).not.toHaveBeenCalled();

	const strictHarness = createSessionHarness(cwd, {
		mode: "strict",
		vaultSources: [{ path: "papers/tp53.md", hash: paperHash }],
	});
	await strictHarness.fireEnd(event);
	expect(strictHarness.stageWikiUpdate).toHaveBeenCalledTimes(1);
	expect(strictHarness.requestWikiReviewUi).toHaveBeenCalledWith({ cwd, sessionId: "sess-1" }, "prop-1");
});

it("skips Wiki staging when Vault source mapping is missing, note hash is tampered, or no active ticket exists", async () => {
	const cwd = await makeTempDir();
	await mkdir(join(cwd, ".pi/research-notes"), { recursive: true });
	const noteBody = "# Unmapped Note\n\nSome synthesis body with enough length to be eligible.\n";
	await writeFile(join(cwd, ".pi/research-notes/unmapped.md"), noteBody, "utf8");
	const noteHash = sha256(noteBody);
	const paperHash = sha256("other-paper");

	const noVaultMap = createSessionHarness(cwd, {
		mode: "automatic",
		vaultSources: [{ path: "papers/different.md", hash: sha256("different") }],
	});
	await noVaultMap.fireEnd({
		toolName: "research_deposit_research_note",
		toolCallId: "dep-unmapped",
		isError: false,
		result: {
			details: {
				status: "written",
				path: ".pi/research-notes/unmapped.md",
				slug: "unmapped",
				note_sha256: noteHash,
				delivery_receipt: { sources: [{ path: "papers/tp53.md", sha256: paperHash }] },
			},
		},
	});
	expect(noVaultMap.stageWikiUpdate).not.toHaveBeenCalled();

	const tampered = createSessionHarness(cwd, {
		mode: "automatic",
		vaultSources: [{ path: "papers/tp53.md", hash: paperHash }],
	});
	await tampered.fireEnd({
		toolName: "research_deposit_research_note",
		toolCallId: "dep-tampered",
		isError: false,
		result: {
			details: {
				status: "written",
				path: ".pi/research-notes/unmapped.md",
				slug: "unmapped",
				note_sha256: "f".repeat(64),
				delivery_receipt: { sources: [{ path: "papers/tp53.md", sha256: paperHash }] },
			},
		},
	});
	expect(tampered.stageWikiUpdate).not.toHaveBeenCalled();

	const noTicket = createSessionHarness(cwd, {
		mode: "automatic",
		vaultSources: [{ path: "papers/tp53.md", hash: paperHash }],
		hasCurrent: false,
	});
	await noTicket.fireEnd({
		toolName: "research_deposit_research_note",
		toolCallId: "dep-noticket",
		isError: false,
		result: {
			details: {
				status: "written",
				path: ".pi/research-notes/unmapped.md",
				slug: "unmapped",
				note_sha256: noteHash,
				delivery_receipt: { sources: [{ path: "papers/tp53.md", sha256: paperHash }] },
			},
		},
	});
	expect(noTicket.stageWikiUpdate).not.toHaveBeenCalled();
});
