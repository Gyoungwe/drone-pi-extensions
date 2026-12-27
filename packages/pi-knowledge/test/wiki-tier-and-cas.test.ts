import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { targetWikiPath } from "../src/core/wiki-policy.js";
import { createKnowledgeWikiReview } from "../src/core/wiki-review.js";
import { createLocalWikiReviewPorts } from "../src/core/wiki-review-node.js";
import {
	classifyKnowledgeProposalTier,
	decorateK1AutoNote,
	isStrictAppendOnly,
} from "../src/core/wiki-tier.js";
import { settingsConfig } from "./helpers/settings-config.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeService(
	vault: string,
	binding: Awaited<ReturnType<ReturnType<typeof settingsConfig>["saveKnowledgeBinding"]>>,
) {
	const requests: Array<{ op: string; input: unknown }> = [];
	const service = {
		binding,
		async check(_ticket: string, _cwd: string) {
			return { project: "alpha" } as never;
		},
		async evidenceReceipts(_ticket: string, _cwd: string, paths: string[]) {
			const sources = await Promise.all(
				paths.map(async (p) => {
					const text = await readFile(join(vault, p), "utf8");
					return {
						path: p,
						hash: sha256(text),
						startLine: 1,
						endLine: text.split("\n").length,
						excerptHash: sha256(text),
						paperDois: [] as string[],
					};
				}),
			);
			return { project: "alpha", sources };
		},
		async request(op: string, input?: unknown) {
			requests.push({ op, input });
			return {};
		},
	};
	return { service, requests };
}

async function createTierFixture(reviewMode: "automatic" | "strict" = "automatic") {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-tier-")));
	roots.push(root);
	const vault = join(root, "Vault");
	const cwd = join(root, "project");
	await Promise.all([
		mkdir(join(vault, "Wiki"), { recursive: true }),
		mkdir(join(vault, "Inbox"), { recursive: true }),
		mkdir(join(vault, "Library/Papers"), { recursive: true }),
		mkdir(join(vault, "Library/Methods"), { recursive: true }),
		mkdir(join(cwd, "scripts"), { recursive: true }),
	]);
	await writeFile(
		join(vault, "Library/Papers/paper-1.md"),
		"# Source Paper\nVerified empirical data.\n",
		"utf8",
	);
	await writeFile(join(cwd, "scripts/batch.py"), "print('deseq2 batch correction')\n", "utf8");
	const config = settingsConfig(join(root, "state"));
	config.own.reviewMode = reviewMode;
	const binding = await config.saveKnowledgeBinding({
		vault,
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy: "none",
	});
	const io = createLocalWikiReviewPorts(config);
	const wiki = createKnowledgeWikiReview(
		createKnowledgeRuntimeHost(),
		config,
		{ invalidateKnowledgeUi: vi.fn() },
		io,
	);
	const { service, requests } = makeService(vault, binding);
	return { root, vault, cwd, binding, io, wiki, service, requests };
}

it("classifies K1 pure-new notes (including safe workspace_sources) and K2 strict append-only", () => {
	expect(
		classifyKnowledgeProposalTier({
			originalContent: null,
			proposedContent: "# New Note\n\nSummary text.\n",
			path: "Wiki/new-note.md",
			project: "alpha",
			hasWorkspaceSources: true,
		}),
	).toEqual({ tier: "K1", reason: "pure-new-note" });
	expect(
		classifyKnowledgeProposalTier({
			originalContent: null,
			proposedContent: "# Inbox Draft\n\nFresh draft.\n",
			path: "Inbox/fresh-draft.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K1", reason: "pure-new-note" });
	const original = "# DESeq2 Batch\n\nExisting draft prose.\n";
	const appended = `${original}\n## 补充记录\n- [[Library/Papers/paper-1]]\n`;
	expect(isStrictAppendOnly(original, appended)).toBe(true);
	expect(
		classifyKnowledgeProposalTier({
			originalContent: original,
			proposedContent: appended,
			path: "Inbox/deseq2.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K2", reason: "strict-append-only" });
	const autoOriginal = "---\norigin: drone-auto\nstatus: draft\n---\n\n# Auto Note\n";
	expect(
		classifyKnowledgeProposalTier({
			originalContent: autoOriginal,
			proposedContent: `${autoOriginal}\n## Appended\n- item\n`,
			path: "Wiki/deseq2-auto.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K2", reason: "strict-append-only" });
	expect(
		classifyKnowledgeProposalTier({
			originalContent: original,
			proposedContent: appended,
			path: "Wiki/deseq2.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K3", reason: "core-wiki-modify" });
});

it("upgrades 1-char edits, inline appends, strict mode, multiFile, existing workspace_sources, and secrets to K3", () => {
	const original = "# DESeq2 Batch\n\nExisting user prose.\n";
	const appended = `${original}\n## 补充记录\n- [[Library/Papers/paper-1]]\n`;
	const oneCharEdit = "# DESeq2 Batch\n\nExisting user prose!\n\n## 补充记录\n- new\n";
	expect(isStrictAppendOnly(original, oneCharEdit)).toBe(false);
	expect(
		classifyKnowledgeProposalTier({
			originalContent: original,
			proposedContent: oneCharEdit,
			path: "Wiki/deseq2.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K3", reason: "prose-rewrite" });
	expect(isStrictAppendOnly("# Title\nLine 1", "# Title\nLine 1 extra")).toBe(false);
	expect(
		classifyKnowledgeProposalTier({
			originalContent: null,
			proposedContent: "# Strict\n",
			path: "Wiki/strict.md",
			project: "alpha",
			reviewMode: "strict",
		}).tier,
	).toBe("K3");
	expect(
		classifyKnowledgeProposalTier({
			originalContent: null,
			proposedContent: "# Multi\n",
			path: "Wiki/multi.md",
			project: "alpha",
			multiFile: true,
		}).tier,
	).toBe("K3");
	expect(
		classifyKnowledgeProposalTier({
			originalContent: original,
			proposedContent: appended,
			path: "Wiki/deseq2.md",
			project: "alpha",
			hasWorkspaceSources: true,
		}),
	).toEqual({ tier: "K3", reason: "workspace-source-existing-note" });
	expect(
		classifyKnowledgeProposalTier({
			originalContent: null,
			proposedContent: "# Leak\nAPI_KEY=sk-1234567890abcdef123456\n",
			path: "Wiki/leak.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K3", reason: "content-safety-risk" });
});

it("decorates K1 auto-written notes cleanly without duplicating YAML frontmatter", () => {
	const id = "11111111-2222-3333-4444-555555555555";
	const withExisting = "---\ntype: wiki\nstatus: unverified\ntags: [bio]\n---\n\n# Note\nBody\n";
	const decorated = decorateK1AutoNote(withExisting, id);
	expect(decorated.match(/^---$/gm)).toHaveLength(2);
	expect(decorated).toContain("type: wiki");
	expect(decorated).toContain("tags: [bio]");
	expect(decorated).toContain("origin: drone-auto");
	expect(decorated).toContain("status: draft");
	expect(decorated).toContain(`proposal_id: ${id}`);
	expect(decorateK1AutoNote(decorated, id)).toBe(decorated);
	const plainDecorated = decorateK1AutoNote("# Plain Note\nHello\n", id);
	expect(plainDecorated.startsWith("---\norigin: drone-auto\nstatus: draft\n")).toBe(true);
	expect(plainDecorated).toContain("# Plain Note\nHello\n");
});

it("allows clean Inbox/ and categorized paths while rejecting traversal, absolute, hidden, nested, and nav pages", () => {
	expect(targetWikiPath("Inbox/quick-method.md", "alpha")).toBe("Inbox/quick-method.md");
	expect(targetWikiPath("Projects/alpha/Inbox/quick-method.md", "alpha")).toBe(
		"Projects/alpha/Inbox/quick-method.md",
	);
	expect(targetWikiPath("Library/Methods/deseq2-batch.md", "alpha")).toBe("Library/Methods/deseq2-batch.md");
	const rejected = [
		"Inbox/../Wiki/escape.md",
		"/Inbox/abs.md",
		"Inbox/.hidden.md",
		".hidden/note.md",
		"Inbox/nested/deep.md",
		"Inbox/Index.md",
		"Inbox/Home.md",
		"Inbox/MOC.md",
		"Wiki/MOC.md",
		"Wiki/Context.md",
		"Projects/beta/Inbox/cross-project.md",
		"Templates/sneaky.md",
		"Indexes/overview.md",
	];
	for (const bad of rejected) {
		expect(() => targetWikiPath(bad, "alpha"), `expected reject for ${bad}`).toThrow();
	}
});

it("auto-applies K1 pure-new note in Inbox/ with workspace_sources and deletes cleanly on CAS undo", async () => {
	const f = await createTierFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "t1", f.cwd, {
		path: "Inbox/batch-script-card.md",
		title: "Batch Script Card",
		markdown: "Summary of batch correction script.",
		rationale: "Capture workspace script note in Inbox.",
		workspace_sources: ["scripts/batch.py"],
	});
	expect(staged.tier).toBe("K1");
	const applied = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(applied).toMatchObject({ status: "applied", tier: "K1", autoApplied: true, vaultWritten: true });
	const written = await readFile(join(f.vault, "Inbox/batch-script-card.md"), "utf8");
	expect(written).toContain("origin: drone-auto");
	expect(written).toContain("status: draft");
	expect(written).toContain(`proposal_id: ${staged.id}`);
	const history = await f.wiki.wikiHistory(f.service, "alpha");
	const first = history[0];
	expect(first).toMatchObject({
		id: staged.id,
		path: "Inbox/batch-script-card.md",
		beforeHash: null,
		tier: "K1",
		autoApplied: true,
	});
	if (!first) throw new Error("Expected history entry");
	const undone = await f.wiki.undoWikiUpdate(f.service, "alpha", staged.id, first.afterHash);
	expect(undone).toEqual({ status: "reverted", path: "Inbox/batch-script-card.md" });
	await expect(readFile(join(f.vault, "Inbox/batch-script-card.md"), "utf8")).rejects.toHaveProperty(
		"code",
		"ENOENT",
	);
	expect(f.requests.filter((r) => r.op === "changed")).toHaveLength(2);
});

it("throws CONFLICT on K1 CAS undo when user edited the note afterward", async () => {
	const f = await createTierFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "t2", f.cwd, {
		path: "Inbox/edited-after-k1.md",
		title: "Edited After K1",
		markdown: "Initial draft.",
		rationale: "Test CONFLICT on undo.",
		workspace_sources: ["scripts/batch.py"],
	});
	await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	const entry = (await f.wiki.wikiHistory(f.service, "alpha"))[0];
	if (!entry) throw new Error("Expected history entry");
	await writeFile(join(f.vault, "Inbox/edited-after-k1.md"), "# User manually edited this\n", "utf8");
	await expect(f.wiki.undoWikiUpdate(f.service, "alpha", staged.id, entry.afterHash)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(await readFile(join(f.vault, "Inbox/edited-after-k1.md"), "utf8")).toBe(
		"# User manually edited this\n",
	);
});

it("fails closed on K1 concurrent file creation race (atomic exclusive create)", async () => {
	const f = await createTierFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "t-race", f.cwd, {
		path: "Inbox/race-target.md",
		title: "Race Target",
		markdown: "Should never overwrite concurrent file.",
		rationale: "Verify atomic exclusive create.",
		source_paths: ["Library/Papers/paper-1.md"],
	});
	await writeFile(join(f.vault, "Inbox/race-target.md"), "# Concurrent User Note\n", "utf8");
	const auto = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(auto.status).toBe("pending");
	expect(await readFile(join(f.vault, "Inbox/race-target.md"), "utf8")).toBe("# Concurrent User Note\n");
});

it("auto-applies K2 strict append-only on Inbox/drone-auto drafts, exposes beforeHash in wikiHistory, and restores byte-identical before on CAS undo", async () => {
	const f = await createTierFixture("automatic");
	const before = "# User Draft Note\n\nCarefully written draft prose.\n";
	await writeFile(join(f.vault, "Inbox/draft-note.md"), before, "utf8");
	const staged = await f.wiki.stageWikiProposal(f.service, "t-k2", f.cwd, {
		path: "Inbox/draft-note.md",
		title: "User Draft Note",
		markdown: "Appended literature link and summary.",
		rationale: "Append new evidence to end of existing Inbox draft.",
		source_paths: ["Library/Papers/paper-1.md"],
	});
	expect(staged.tier).toBe("K2");
	const applied = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(applied).toMatchObject({ status: "applied", tier: "K2", autoApplied: true, vaultWritten: true });
	const afterWrite = await readFile(join(f.vault, "Inbox/draft-note.md"), "utf8");
	expect(afterWrite.startsWith(before.trimEnd())).toBe(true);
	const history = await f.wiki.wikiHistory(f.service, "alpha");
	expect(history[0]).toMatchObject({
		id: staged.id,
		path: "Inbox/draft-note.md",
		beforeHash: sha256(before),
		afterHash: sha256(afterWrite),
		tier: "K2",
		autoApplied: true,
	});
	const reviewed = JSON.parse(
		await readFile(
			join(f.root, "state", f.binding.vaultId, "wiki-review/reviewed", `${staged.id}.json`),
			"utf8",
		),
	);
	expect(reviewed).toMatchObject({ tier: "K2", autoApplied: true, before, beforeHash: sha256(before) });
	const undone = await f.wiki.undoWikiUpdate(f.service, "alpha", staged.id, reviewed.afterHash);
	expect(undone).toEqual({ status: "reverted", path: "Inbox/draft-note.md" });
	expect(await readFile(join(f.vault, "Inbox/draft-note.md"), "utf8")).toBe(before);
});

it("forces K3 pending with batchId when modifying existing prose or managed block, and blocks symlink parent", async () => {
	const f = await createTierFixture("automatic");
	const existingWithManaged =
		"# Existing\n\n<!-- pi-agent:managed:start -->\nOld summary.\n<!-- pi-agent:managed:end -->\n\n## Human review\nMy notes.\n";
	await writeFile(join(f.vault, "Wiki/rewrite-me.md"), existingWithManaged, "utf8");
	const staged = await f.wiki.stageWikiProposal(f.service, "t-k3", f.cwd, {
		path: "Wiki/rewrite-me.md",
		title: "Existing",
		markdown: "Rewritten summary replacing middle block.",
		rationale: "Update existing synthesis.",
		source_paths: ["Library/Papers/paper-1.md"],
		batchId: "batch-lit-2026-12-27",
	});
	expect(staged.tier).toBe("K3");
	expect(staged.batchId).toBe("batch-lit-2026-12-27");
	const auto = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(auto.status).toBe("pending");
	expect(await readFile(join(f.vault, "Wiki/rewrite-me.md"), "utf8")).toBe(existingWithManaged);
	const listed = await f.wiki.listWikiProposals(f.service, "alpha");
	expect(listed.items).toEqual([
		expect.objectContaining({ id: staged.id, tier: "K3", batchId: "batch-lit-2026-12-27" }),
	]);
	expect(await f.wiki.previewWikiProposal(f.service, staged.id, "alpha")).toMatchObject({
		tier: "K3",
		batchId: "batch-lit-2026-12-27",
	});
	const outside = join(f.root, "outside");
	await mkdir(outside, { recursive: true });
	await rm(join(f.vault, "Inbox"), { recursive: true, force: true });
	await symlink(outside, join(f.vault, "Inbox"));
	await expect(
		f.wiki.stageWikiProposal(f.service, "t-sym", f.cwd, {
			path: "Inbox/symlink-escape.md",
			title: "Symlink Escape",
			markdown: "Should fail symlink check.",
			rationale: "Verify symlink rejection.",
			source_paths: ["Library/Papers/paper-1.md"],
		}),
	).rejects.toThrow("symlinks");
});
