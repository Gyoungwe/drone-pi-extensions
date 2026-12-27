import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { immutableWikiProposalHash } from "../src/core/wiki-policy.js";
import { createKnowledgeWikiReview } from "../src/core/wiki-review.js";
import { createLocalWikiReviewPorts } from "../src/core/wiki-review-node.js";
import {
	collectWorkspaceSourceReceipts,
	validateWorkspaceSourcePath,
	validateWorkspaceSourcePaths,
} from "../src/core/wiki-workspace-sources.js";
import { settingsConfig } from "./helpers/settings-config.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function seedWorkspaceFiles(cwd: string, vault: string) {
	const snippet = "# Nature Volcano Recipe\nUse desaturated crimson (#C0392B) and slate (#2C3E50).\n";
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
	const rScript = "library(ggplot2)\n# volcano styling\n";
	const vaultNote = "# Vault Paper\nVerified note.\n";
	await writeFile(join(cwd, "_e2e_fixtures/paper_snippet.md"), snippet, "utf8");
	await writeFile(join(cwd, "figures/volcano_ref.png"), pngBytes);
	await writeFile(join(cwd, "scripts/plot_volcano.R"), rScript, "utf8");
	await writeFile(join(vault, "Library/Papers/verified.md"), vaultNote, "utf8");
	return { snippet, pngBytes, rScript, vaultNote };
}

async function createWikiFixture(reviewMode: "strict" | "automatic" = "automatic") {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-ws-sources-")));
	roots.push(root);
	const vault = join(root, "Vault");
	const cwd = join(root, "project");
	const outside = join(root, "outside");
	await Promise.all([
		mkdir(join(vault, "Wiki"), { recursive: true }),
		mkdir(join(vault, "Library/Papers"), { recursive: true }),
		mkdir(join(cwd, "_e2e_fixtures"), { recursive: true }),
		mkdir(join(cwd, "figures"), { recursive: true }),
		mkdir(join(cwd, "scripts"), { recursive: true }),
		mkdir(outside, { recursive: true }),
	]);
	const files = await seedWorkspaceFiles(cwd, vault);
	const readNotes = new Map([
		[
			"Library/Papers/verified.md",
			{
				path: "Library/Papers/verified.md",
				hash: sha256(files.vaultNote),
				startLine: 1,
				endLine: 2,
				excerptHash: sha256(files.vaultNote),
				paperDois: [] as string[],
			},
		],
	]);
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
			return {
				project: "alpha",
				sources: paths.map((p) => {
					const found = readNotes.get(p);
					if (!found) throw new Error(`Source was not read this turn: ${p}`);
					return { ...found };
				}),
			};
		},
		request: vi.fn(async () => ({})),
	};
	return { root, vault, cwd, outside, binding, io, wiki, service, ...files };
}

it("stages, previews, auto-applies K1 pure-new workspace-sourced note, and requires human review in strict mode", async () => {
	const f = await createWikiFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
		path: "Wiki/nature-volcano.md",
		title: "Nature Volcano Recipe",
		markdown: "Use desaturated crimson and slate with minimal gridlines.",
		rationale: "Distill plotting recipe from workspace reference materials.",
		workspace_sources: [
			"_e2e_fixtures/paper_snippet.md",
			"figures/volcano_ref.png",
			"scripts/plot_volcano.R",
		],
	});
	expect(staged.status).toBe("pending");
	expect(staged.tier).toBe("K1");
	expect(staged.vaultWritten).toBe(false);
	expect(staged.sources).toEqual([
		expect.objectContaining({
			kind: "workspace",
			path: "_e2e_fixtures/paper_snippet.md",
			bytes: Buffer.byteLength(f.snippet),
			hash: sha256(f.snippet),
		}),
		expect.objectContaining({
			kind: "workspace",
			path: "figures/volcano_ref.png",
			bytes: f.pngBytes.length,
			hash: sha256(f.pngBytes),
		}),
		expect.objectContaining({
			kind: "workspace",
			path: "scripts/plot_volcano.R",
			bytes: Buffer.byteLength(f.rScript),
			hash: sha256(f.rScript),
		}),
	]);
	const preview = await f.wiki.previewWikiProposal(f.service, staged.id, "alpha");
	expect(preview.canApply).toBe(true);
	expect(preview.tier).toBe("K1");
	expect(preview.after).toContain("`[workspace] _e2e_fixtures/paper_snippet.md`");
	expect(preview.sources.every((s: { kind?: string }) => s.kind === "workspace")).toBe(true);
	const autoAttempt = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(autoAttempt).toMatchObject({
		id: staged.id,
		status: "applied",
		tier: "K1",
		autoApplied: true,
		vaultWritten: true,
	});
	const written = await readFile(join(f.vault, "Wiki/nature-volcano.md"), "utf8");
	expect(written).toContain("origin: drone-auto");
	expect(written).toContain("status: draft");
	expect(written).toContain(`proposal_id: ${staged.id}`);
	expect(written).toContain("`[workspace] figures/volcano_ref.png`");
	expect(written).toContain(sha256(f.pngBytes));
});

it("refuses auto-apply in strict mode and completes human apply lifecycle", async () => {
	const strict = await createWikiFixture("strict");
	const strictStaged = await strict.wiki.stageWikiProposal(strict.service, "ticket-1", strict.cwd, {
		path: "Wiki/nature-volcano-strict.md",
		title: "Nature Volcano Strict",
		markdown: "Strict mode check.",
		rationale: "Ensure strict review requires confirmation.",
		workspace_sources: ["_e2e_fixtures/paper_snippet.md"],
	});
	expect(strictStaged.tier).toBe("K3");
	const strictAuto = await strict.wiki.autoApplyWikiProposal(
		strict.service,
		strictStaged.id,
		"alpha",
		strictStaged.proposalHash,
	);
	expect(strictAuto).toMatchObject({ id: strictStaged.id, status: "pending", reason: "strict-review" });
	const applied = await strict.wiki.decideWikiProposal(
		strict.service,
		strictStaged.id,
		"alpha",
		strictStaged.proposalHash,
		"apply",
	);
	expect(applied).toMatchObject({ status: "applied", vaultWritten: true, humanReviewed: true });
});

it("supports empty source_paths with workspace_sources and human reject without writing Vault", async () => {
	const f = await createWikiFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
		path: "Projects/alpha/Wiki/volcano-alt.md",
		title: "Volcano Alt",
		markdown: "Alternative palette notes.",
		rationale: "Test rejection flow.",
		source_paths: [],
		workspace_sources: ["_e2e_fixtures/paper_snippet.md"],
	});
	const rejected = await f.wiki.decideWikiProposal(
		f.service,
		staged.id,
		"alpha",
		staged.proposalHash,
		"reject",
	);
	expect(rejected).toMatchObject({ status: "rejected", vaultWritten: false });
	await expect(readFile(join(f.vault, "Projects/alpha/Wiki/volcano-alt.md"), "utf8")).rejects.toHaveProperty(
		"code",
		"ENOENT",
	);
});

it("allows combining verified Vault source_paths with workspace_sources up to 12 total", async () => {
	const f = await createWikiFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
		path: "Wiki/combined-recipe.md",
		title: "Combined Recipe",
		markdown: "Synthesized from Vault note and workspace figure.",
		rationale: "Combine verified note and reference image.",
		source_paths: ["Library/Papers/verified.md"],
		workspace_sources: ["figures/volcano_ref.png"],
	});
	expect(staged.sources).toHaveLength(2);
	expect(staged.sources[0].path).toBe("Library/Papers/verified.md");
	expect(staged.sources[1]).toMatchObject({ kind: "workspace", path: "figures/volcano_ref.png" });
	expect(staged.tier).toBe("K1");
	const autoAttempt = await f.wiki.autoApplyWikiProposal(f.service, staged.id, "alpha", staged.proposalHash);
	expect(autoAttempt).toMatchObject({ status: "applied", tier: "K1", autoApplied: true });
});

it("rejects traversal, absolute paths, hidden/sensitive paths, control chars, disallowed extensions, and over-limit inputs", () => {
	const badPaths = [
		"../outside.md",
		"sub/../../outside.md",
		"/etc/passwd.txt",
		"C:/secret.md",
		"sub\\file.md",
		"https://example.com/paper.md",
		".env",
		".env.local",
		".git/HEAD",
		".git/config.txt",
		".ssh/config.txt",
		".pi/settings.json",
		".aws/credentials.txt",
		".npmrc",
		".netrc",
		"sub/.hidden.md",
		"id_rsa.txt",
		"aws_credentials.json",
		"my_secret.md",
		"auth_token.txt",
		"api_key.yaml",
		"keys/prod.json",
		"ref\0.md",
		"ref\n.md",
		"script.sh",
		"binary.exe",
		"noext",
		`${"a".repeat(238)}.md`,
	];
	for (const bad of badPaths) {
		expect(() => validateWorkspaceSourcePath(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow();
	}
	expect(() => validateWorkspaceSourcePaths([])).toThrow();
	expect(() =>
		validateWorkspaceSourcePaths(Array.from({ length: 13 }, (_, i) => `figures/fig_${i}.png`)),
	).toThrow();
	expect(() => validateWorkspaceSourcePaths(["figures/a.png", "figures/a.png"])).toThrow("duplicate");
});

it("blocks symlink escapes, symlink to .env, directories, and missing files", async () => {
	const f = await createWikiFixture("strict");
	await writeFile(join(f.outside, "escaped.md"), "outside secret\n", "utf8");
	await symlink(join(f.outside, "escaped.md"), join(f.cwd, "figures/escape_link.md"));
	await writeFile(join(f.cwd, ".env"), "API_KEY=123\n", "utf8");
	await symlink(join(f.cwd, ".env"), join(f.cwd, "figures/env_link.txt"));
	await mkdir(join(f.cwd, "figures/folder.md"), { recursive: true });

	expect(() => collectWorkspaceSourceReceipts(f.cwd, ["figures/escape_link.md"])).toThrow("escapes");
	expect(() => collectWorkspaceSourceReceipts(f.cwd, ["figures/env_link.txt"])).toThrow();
	expect(() => collectWorkspaceSourceReceipts(f.cwd, ["figures/folder.md"])).toThrow("regular file");
	expect(() => collectWorkspaceSourceReceipts(f.cwd, ["figures/does_not_exist.png"])).toThrow(
		"does not exist",
	);
});

it("blocks empty sources, >12 combined sources, and unread Vault source_paths", async () => {
	const f = await createWikiFixture("strict");
	await expect(
		f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
			path: "Wiki/empty.md",
			title: "Empty",
			markdown: "No sources",
			rationale: "Should fail",
			source_paths: [],
			workspace_sources: [],
		}),
	).rejects.toThrow("1–12");

	const twelveFiles = await Promise.all(
		Array.from({ length: 12 }, async (_, i) => {
			const rel = `figures/p_${i}.png`;
			await writeFile(join(f.cwd, rel), f.pngBytes);
			return rel;
		}),
	);
	await expect(
		f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
			path: "Wiki/too-many.md",
			title: "Too Many",
			markdown: "Over limit",
			rationale: "Should fail",
			source_paths: ["Library/Papers/verified.md"],
			workspace_sources: twelveFiles,
		}),
	).rejects.toThrow("at most 12");

	await expect(
		f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
			path: "Wiki/unread.md",
			title: "Unread",
			markdown: "Unread note",
			rationale: "Should fail",
			source_paths: ["Library/Papers/unread.md"],
		}),
	).rejects.toThrow("Source was not read this turn");
});

it("rejects tampered workspace source receipts in persisted proposal JSON during preview and apply", async () => {
	const f = await createWikiFixture("strict");
	const staged = await f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
		path: "Wiki/tamper-check.md",
		title: "Tamper Check",
		markdown: "Valid content",
		rationale: "Check persisted validation",
		workspace_sources: ["_e2e_fixtures/paper_snippet.md"],
	});
	const pendingPath = `${f.binding.vaultId}/wiki-review/pending/${staged.id}.json`;
	const stored = await f.io.state.read(pendingPath);
	if (!stored) throw new Error("Expected pending proposal");
	const tampered: Record<string, unknown> = {
		...(stored.value as Record<string, unknown>),
		sources: [
			{
				kind: "workspace",
				path: "../.env",
				hash: "a".repeat(64),
				bytes: 10,
				startLine: 0,
				endLine: 0,
				excerptHash: "a".repeat(64),
			},
		],
	};
	tampered.proposalHash = immutableWikiProposalHash(tampered as never);
	await f.io.state.write(pendingPath, tampered, stored.version);

	await expect(f.wiki.previewWikiProposal(f.service, staged.id, "alpha")).rejects.toThrow("not allowed");
	await expect(
		f.wiki.decideWikiProposal(f.service, staged.id, "alpha", String(tampered.proposalHash), "apply"),
	).rejects.toThrow("not allowed");
});
