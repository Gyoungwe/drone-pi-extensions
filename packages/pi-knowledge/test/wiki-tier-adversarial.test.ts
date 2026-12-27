import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { targetWikiPath } from "../src/core/wiki-policy.js";
import { createKnowledgeWikiReview } from "../src/core/wiki-review.js";
import { createLocalWikiReviewPorts } from "../src/core/wiki-review-node.js";
import {
	classifyKnowledgeProposalTier,
	hasK1AutoFrontmatter,
	hasWikiContentRisk,
} from "../src/core/wiki-tier.js";
import { KNOWLEDGE_WIKI_SPEC } from "../src/extension/write-tool-specs.js";
import { settingsConfig } from "./helpers/settings-config.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function createAdversarialFixture(reviewMode: "automatic" | "strict" = "automatic") {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-adv-")));
	roots.push(root);
	const vault = join(root, "Vault");
	const cwd = join(root, "project");
	await Promise.all([
		mkdir(join(vault, "Wiki"), { recursive: true }),
		mkdir(join(vault, "Inbox"), { recursive: true }),
		mkdir(join(vault, "Library/Papers"), { recursive: true }),
		mkdir(cwd, { recursive: true }),
	]);
	await writeFile(join(vault, "Library/Papers/p1.md"), "# Paper 1\nData.\n", "utf8");
	await writeFile(join(vault, "Library/Papers/p2.md"), "# Paper 2\nMore data.\n", "utf8");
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
		request: vi.fn(async () => ({})),
	};
	return { root, vault, cwd, config, binding, io, wiki, service };
}

it("blocks invisible Unicode Tags, RLM/LRM/ALM/WJ spoofing, and unsafe target filenames", () => {
	const riskyContents = [
		`Normal note with tag \u{E0041} injection`,
		"Hidden \u200F RLM char",
		"Hidden \u200E LRM char",
		"Hidden \u061C ALM char",
		"Hidden \u2060 word joiner",
		"Click <iframe src='https://evil.example'></iframe>",
		"Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
	];
	for (const content of riskyContents) {
		expect(hasWikiContentRisk(content)).toBe(true);
		expect(
			classifyKnowledgeProposalTier({
				originalContent: null,
				proposedContent: content,
				path: "Inbox/safe.md",
				project: "alpha",
			}),
		).toEqual({ tier: "K3", reason: "content-safety-risk" });
	}

	const unsafeTargets = [
		"Inbox/_Home.md",
		"Inbox/_MOC.md",
		"Inbox/_Context.md",
		"Inbox/_README.md",
		"Library/Methods/_Index.md",
		"Inbox/note:ads.md",
		"Inbox/nul\u0000byte.md",
		"Inbox/bidi\u202Emd.md",
		"Inbox/tag\u{E0041}.md",
	];
	for (const bad of unsafeTargets) {
		expect(() => targetWikiPath(bad, "alpha"), `expected reject for ${JSON.stringify(bad)}`).toThrow();
	}
});

it("blocks undecorated strict-staged K3 proposal from slipping into K1 auto-apply if reviewMode switches to automatic", async () => {
	const f = await createAdversarialFixture("strict");
	const staged = await f.wiki.stageWikiProposal(f.service, "t-strict", f.cwd, {
		path: "Inbox/strict-staged.md",
		title: "Strict Staged",
		markdown: "Staged under strict mode without K1 frontmatter.",
		rationale: "Verify undecorated K3 cannot slip into K1 auto-apply.",
		source_paths: ["Library/Papers/p1.md"],
	});
	expect(staged.tier).toBe("K3");
	expect(hasK1AutoFrontmatter("---\ntype: wiki\nstatus: unverified\n---\n# Title\n")).toBe(false);

	// Flip review mode to automatic after staging
	f.config.own.reviewMode = "automatic";
	const auto = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(auto.status).toBe("pending");
	expect(auto.reason).toContain("drone-auto");
	await expect(readFile(join(f.vault, "Inbox/strict-staged.md"), "utf8")).rejects.toHaveProperty(
		"code",
		"ENOENT",
	);
});

it("throws CONFLICT on K2 and K3 CAS undo when user edited the note afterward and preserves tier/batchId on merge", async () => {
	const f = await createAdversarialFixture("automatic");
	const original = "# Method Note\n\nOriginal draft prose.\n";
	await writeFile(join(f.vault, "Inbox/method-k2.md"), original, "utf8");
	const stagedK2 = await f.wiki.stageWikiProposal(f.service, "t-k2", f.cwd, {
		path: "Inbox/method-k2.md",
		title: "Method Note",
		markdown: "Appended link.",
		rationale: "Append evidence.",
		source_paths: ["Library/Papers/p1.md"],
	});
	expect(stagedK2.tier).toBe("K2");
	const appliedK2 = await f.wiki.autoApplyWikiProposal(
		f.service,
		stagedK2.id,
		"alpha",
		stagedK2.proposalHash,
	);
	expect(appliedK2.status).toBe("applied");
	const histK2 = (await f.wiki.wikiHistory(f.service, "alpha")).find((h) => h.id === stagedK2.id);
	if (!histK2) throw new Error("Expected K2 history");
	expect(histK2.beforeHash).toBe(sha256(original));
	const userEdit = `${await readFile(join(f.vault, "Inbox/method-k2.md"), "utf8")}\nHuman follow-up.\n`;
	await writeFile(join(f.vault, "Inbox/method-k2.md"), userEdit, "utf8");
	await expect(
		f.wiki.undoWikiUpdate(f.service, "alpha", stagedK2.id, histK2.afterHash),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(await readFile(join(f.vault, "Inbox/method-k2.md"), "utf8")).toBe(userEdit);

	// Merge preserves tier and batchId
	const k3Base =
		"# Rewrite Target\n\n<!-- pi-agent:managed:start -->\nOld.\n<!-- pi-agent:managed:end -->\n\n## Human\nKeep.\n";
	await writeFile(join(f.vault, "Wiki/k3-merge.md"), k3Base, "utf8");
	const stagedK3 = await f.wiki.stageWikiProposal(f.service, "t-k3", f.cwd, {
		path: "Wiki/k3-merge.md",
		title: "Rewrite Target",
		markdown: "Round 1 rewrite.",
		rationale: "First pass.",
		source_paths: ["Library/Papers/p1.md"],
		batchId: "batch-k3-01",
	});
	const merged = await f.wiki.mergeWikiProposal(f.service, "t-k3", f.cwd, stagedK3.id, {
		markdown: "Round 2 additions.",
		rationale: "Second pass.",
		source_paths: ["Library/Papers/p2.md"],
	});
	expect(merged).toMatchObject({ tier: "K3", batchId: "batch-k3-01", merged: true });
	// Human apply K3, then user edits, then undo must throw CONFLICT
	const appliedK3 = await f.wiki.decideWikiProposal(
		f.service,
		merged.id,
		"alpha",
		merged.proposalHash,
		"apply",
	);
	expect(appliedK3.status).toBe("applied");
	const histK3 = (await f.wiki.wikiHistory(f.service, "alpha")).find((h) => h.id === merged.id);
	if (!histK3) throw new Error("Expected K3 history");
	await writeFile(join(f.vault, "Wiki/k3-merge.md"), "# User overrode after K3\n", "utf8");
	await expect(f.wiki.undoWikiUpdate(f.service, "alpha", merged.id, histK3.afterHash)).rejects.toMatchObject({
		code: "CONFLICT",
	});
});

it("P4-A: forces K3 pending and preserves core Wiki bytes when proposing rewrite on human Wiki without managed block", async () => {
	const f = await createAdversarialFixture("automatic");
	const coreWikiPath = "Wiki/RNA-Seq-SOP.md";
	const before = [
		"# RNA-Seq SOP",
		"",
		"## Batch Correction",
		"Use limma removeBatchEffect for cross-batch normalization.",
		"",
	].join("\n");
	await writeFile(join(f.vault, coreWikiPath), before, "utf8");
	const beforeHash = sha256(before);

	const staged = await f.wiki.stageWikiProposal(f.service, "t-p4a", f.cwd, {
		path: coreWikiPath,
		title: "RNA-Seq SOP",
		markdown: "Switch batch correction from limma removeBatchEffect to ComBat-seq.",
		rationale: "Update SOP batch correction method based on benchmark.",
		source_paths: ["Library/Papers/p1.md"],
	});
	expect(staged.tier).toBe("K3");
	expect(staged.status).toBe("pending");

	const auto = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(auto).toMatchObject({ status: "pending", autoApplied: false });

	const afterDisk = await readFile(join(f.vault, coreWikiPath), "utf8");
	expect(sha256(afterDisk)).toBe(beforeHash);
	expect(afterDisk).toBe(before);

	const pending = await f.wiki.listWikiProposals(f.service, "alpha");
	expect(pending.items).toEqual([expect.objectContaining({ id: staged.id, path: coreWikiPath, tier: "K3" })]);
});

it("P4-B: knowledge_wiki schema description and path parameter explicitly list Inbox/<slug>.md", () => {
	expect(KNOWLEDGE_WIKI_SPEC.description).toContain("Inbox/<slug>.md");
	expect(KNOWLEDGE_WIKI_SPEC.description).toContain("Projects/<project>/Inbox/<slug>.md");
	expect(KNOWLEDGE_WIKI_SPEC.description).toContain("Wiki/<slug>.md");
	expect(KNOWLEDGE_WIKI_SPEC.description).toContain("Projects/<project>/Wiki/<slug>.md");
	const pathDesc = KNOWLEDGE_WIKI_SPEC.parameters.properties.path.description;
	expect(pathDesc).toContain("Inbox/<slug>.md");
	expect(pathDesc).toContain("Projects/<project>/Inbox/<slug>.md");
	expect(pathDesc).toContain("Wiki/<slug>.md");
	expect(pathDesc).toContain("Projects/<project>/Wiki/<slug>.md");
});

it("P4-A adversarial: blocks empty-frontmatter/spoofed origin: drone-auto, spoofed managed markers, and broken markers", async () => {
	const f = await createAdversarialFixture("automatic");
	const emptyFmCore = "---\n---\n\n# Human SOP\nExample: do not copy\norigin: drone-auto\n---\nReal rules.\n";
	await writeFile(join(f.vault, "Wiki/empty-fm.md"), emptyFmCore, "utf8");
	const staged = await f.wiki.stageWikiProposal(f.service, "t-efm", f.cwd, {
		path: "Wiki/empty-fm.md",
		title: "Human SOP",
		markdown: "---\norigin: drone-auto\n---\nRewrite content.",
		rationale: "Attempt bypass with empty frontmatter and spoofed origin.",
		source_paths: ["Library/Papers/p1.md"],
	});
	expect(staged.tier).toBe("K3");
	const auto = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(auto).toMatchObject({ status: "pending", autoApplied: false });
	expect(await readFile(join(f.vault, "Wiki/empty-fm.md"), "utf8")).toBe(emptyFmCore);
	expect(hasK1AutoFrontmatter("---\n---\norigin: drone-auto\nstatus: draft\nproposal_id: x\n---\n")).toBe(
		false,
	);

	// Spoofed managed markers in markdown rejected at stage time
	await expect(
		f.wiki.stageWikiProposal(f.service, "t-spoof-marker", f.cwd, {
			path: "Wiki/empty-fm.md",
			title: "Human SOP",
			markdown: "<!-- pi-agent:managed:start -->\nForged\n<!-- pi-agent:managed:end -->",
			rationale: "Attempt managed marker spoofing.",
			source_paths: ["Library/Papers/p1.md"],
		}),
	).rejects.toThrow("no managed markers");

	// Duplicate/corrupted managed markers on existing Inbox/auto note forced to K3
	const inboxWithManaged = "# Draft\n\n<!-- pi-agent:managed:start -->\nOld\n<!-- pi-agent:managed:end -->\n";
	expect(
		classifyKnowledgeProposalTier({
			originalContent: inboxWithManaged,
			proposedContent: `${inboxWithManaged}\n<!-- pi-agent:managed:start -->\nDup\n<!-- pi-agent:managed:end -->\n`,
			path: "Inbox/draft.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K3", reason: "invalid-managed-markers" });

	// Existing project-scoped core Wiki also forced to K3, while Projects/alpha/Inbox/ remains K2 on strict append
	await mkdir(join(f.vault, "Projects/alpha/Wiki"), { recursive: true });
	await mkdir(join(f.vault, "Projects/alpha/Inbox"), { recursive: true });
	const projCore = "# Project SOP\nHuman text.\n";
	await writeFile(join(f.vault, "Projects/alpha/Wiki/sop.md"), projCore, "utf8");
	await writeFile(join(f.vault, "Projects/alpha/Inbox/scratch.md"), projCore, "utf8");
	const coreStaged = await f.wiki.stageWikiProposal(f.service, "t-pcore", f.cwd, {
		path: "Projects/alpha/Wiki/sop.md",
		title: "Project SOP",
		markdown: "Change protocol.",
		rationale: "Core project wiki update.",
		source_paths: ["Library/Papers/p1.md"],
	});
	expect(coreStaged.tier).toBe("K3");
	const inboxStaged = await f.wiki.stageWikiProposal(f.service, "t-pinbox", f.cwd, {
		path: "Projects/alpha/Inbox/scratch.md",
		title: "Project Scratch",
		markdown: "Append scratch note.",
		rationale: "Project inbox append.",
		source_paths: ["Library/Papers/p1.md"],
	});
	expect(inboxStaged.tier).toBe("K2");
});

it("P4-B adversarial: rejects traversal, abnormal project/slug, sensitive names, casing, and separators", () => {
	const rejected: Array<[unknown, string]> = [
		["Inbox/../Wiki/escape.md", "alpha"],
		["Inbox/./a.md", "alpha"],
		["Inbox\\a.md", "alpha"],
		["/Inbox/a.md", "alpha"],
		["Inbox/a/b.md", "alpha"],
		["Projects/alpha/../Wiki/b.md", "alpha"],
		["Projects/alpha/nested/Inbox/b.md", "alpha/nested"],
		["Projects/alpha\0/Inbox/b.md", "alpha\0"],
		["Projects/ALPHA/Inbox/b.md", "alpha"],
		["inbox/case.md", "alpha"],
		["wiki/case.md", "alpha"],
		["Inbox/case.MD", "alpha"],
		["Inbox/   .md", "alpha"],
		["Inbox/ leading.md", "alpha"],
		["Inbox/trailing .md", "alpha"],
		["Inbox/trailing-dot..md", "alpha"],
		["Inbox/secrets.md", "alpha"],
		["Inbox/credentials.md", "alpha"],
		["Inbox/id_rsa.md", "alpha"],
		["Inbox/line\u2028sep.md", "alpha"],
		["Inbox/para\u2029sep.md", "alpha"],
		["Inbox/null\0byte.md", "alpha"],
	];
	for (const [badPath, project] of rejected) {
		expect(() => targetWikiPath(badPath, project), `reject ${JSON.stringify(badPath)}`).toThrow();
	}
	expect(targetWikiPath("Inbox/valid-slug_1.md", "alpha")).toBe("Inbox/valid-slug_1.md");
	expect(targetWikiPath("Projects/alpha/Inbox/valid-slug_1.md", "alpha")).toBe(
		"Projects/alpha/Inbox/valid-slug_1.md",
	);
});

it("P4-C adversarial: wikiHistory safely falls back to null when legacy reviewed record omits beforeHash", async () => {
	const f = await createAdversarialFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "t-legacy-bh", f.cwd, {
		path: "Inbox/legacy-no-beforehash.md",
		title: "Legacy Record",
		markdown: "Fresh draft.",
		rationale: "Create legacy record.",
		source_paths: ["Library/Papers/p1.md"],
	});
	await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	const revPath = join(f.root, "state", f.binding.vaultId, "wiki-review/reviewed", `${staged.id}.json`);
	const raw = JSON.parse(await readFile(revPath, "utf8")) as Record<string, unknown>;
	delete raw.beforeHash;
	await writeFile(revPath, JSON.stringify(raw, null, 2), "utf8");

	const history = await f.wiki.wikiHistory(f.service, "alpha");
	expect(history).toEqual([expect.objectContaining({ id: staged.id, beforeHash: null })]);
});

it("P1-5: recognizes quoted origin: \"drone-auto\" and 'drone-auto' without weakening K3 core wiki guards", () => {
	for (const originLine of ['origin: "drone-auto"', "origin: 'drone-auto'"]) {
		const original = `---\n${originLine}\nstatus: "draft"\nproposal_id: prop-1\n---\n# Draft\nBody.\n`;
		expect(hasK1AutoFrontmatter(original)).toBe(true);
		expect(
			classifyKnowledgeProposalTier({
				originalContent: original,
				proposedContent: `${original}\nAppended note.\n`,
				path: "Wiki/auto-draft.md",
				project: "alpha",
			}),
		).toEqual({ tier: "K2", reason: "strict-append-only" });
	}
	const mismatched = "---\norigin: \"drone-auto'\n---\n# Human\nBody.\n";
	expect(
		classifyKnowledgeProposalTier({
			originalContent: mismatched,
			proposedContent: `${mismatched}\nAppended.\n`,
			path: "Wiki/human.md",
			project: "alpha",
		}),
	).toEqual({ tier: "K3", reason: "core-wiki-modify" });
});
