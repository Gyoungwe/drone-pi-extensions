import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { immutableWikiProposalHash } from "../src/core/wiki-policy.js";
import { createKnowledgeWikiReview } from "../src/core/wiki-review.js";
import { createLocalWikiReviewPorts } from "../src/core/wiki-review-node.js";
import { hasNonVaultSource } from "../src/core/wiki-review-support.js";
import {
	collectWorkspaceSourceReceipts,
	MAX_WORKSPACE_SOURCE_BYTES,
	validateWorkspaceSourcePath,
	validateWorkspaceSourcePaths,
} from "../src/core/wiki-workspace-sources.js";
import { settingsConfig } from "./helpers/settings-config.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function createSecurityFixture(reviewMode: "strict" | "automatic" = "automatic") {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-ws-sec-")));
	roots.push(root);
	const vault = join(root, "Vault");
	const cwd = join(root, "project");
	const outside = join(root, "outside");
	await Promise.all([
		mkdir(join(vault, "Wiki"), { recursive: true }),
		mkdir(join(vault, "Library/Papers"), { recursive: true }),
		mkdir(join(cwd, "figures"), { recursive: true }),
		mkdir(join(cwd, "Library/Papers"), { recursive: true }),
		mkdir(outside, { recursive: true }),
	]);
	const vaultNote = "# Vault Paper\nVerified note.\n";
	await writeFile(join(vault, "Library/Papers/verified.md"), vaultNote, "utf8");
	await writeFile(join(cwd, "Library/Papers/verified.md"), "workspace copy\n", "utf8");
	const readNotes = new Map([
		[
			"Library/Papers/verified.md",
			{
				path: "Library/Papers/verified.md",
				hash: sha256(vaultNote),
				startLine: 1,
				endLine: 2,
				excerptHash: sha256(vaultNote),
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
	return { root, vault, cwd, outside, binding, io, wiki, service };
}

it("blocks Unicode/fullwidth/C1/zero-width/drive-relative/markdown-breakout paths and allows benign scientific names", () => {
	const adversarialPaths = [
		"C:foo.md",
		"c:relative.txt",
		"Ｃ:foo.md",
		"C：foo.md",
		"a/b\\c.md",
		"a／b.md",
		"a＼b.md",
		"．．/outside.md",
		"．env.local.txt",
		"ｓｅｃｒｅｔ.txt",
		"dir../a.md",
		"ref\u0085.md",
		"ref\u009b.md",
		"sec\u200Bret.txt",
		"\u200B.env.txt",
		"safe\u202Egpj.md",
		"\uFEFFnotes.md",
		"notes\u00AD.md",
		"figures/a`<!-- pi-agent:managed:end -->b.md",
		"figures/<script>.md",
		"credentials.json",
		"aws_secret.yaml",
		"token.txt",
		"private_key.py",
		"privateKey.py",
		"apiKey.yaml",
		"authToken.txt",
		".env.local.txt",
		"server.key.txt",
		"cert.pem.txt",
		"app.env.txt",
		"key.txt",
		"env.txt",
		"shadow.txt",
		"service_account.json",
	];
	for (const bad of adversarialPaths) {
		expect(() => validateWorkspaceSourcePath(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow();
	}
	expect(() => validateWorkspaceSourcePaths(["notes/caf\u00E9.md", "notes/cafe\u0301.md"])).toThrow(
		"duplicate",
	);

	const benignScientificPaths = [
		"data/key_genes.csv",
		"figures/monkey_brain.png",
		"notes/key_findings.md",
		"data/secretome_analysis.csv",
		"data/secreted_proteins.tsv",
		"scripts/tokenizer_bench.py",
		"figures/rain_shadow_effect.png",
		"data/env_factors.csv",
		"config/conda_env.yaml",
		"notes/caf\u00E9_study.md",
	];
	for (const ok of benignScientificPaths) {
		expect(() => validateWorkspaceSourcePath(ok), `expected allow for ${JSON.stringify(ok)}`).not.toThrow();
	}
});

it("blocks intermediate directory symlink escapes, hardlinks, FIFOs, and >64 MiB files without leaking host paths", async () => {
	const f = await createSecurityFixture("strict");
	await writeFile(join(f.outside, "escaped_in_dir.md"), "outside secret\n", "utf8");
	await symlink(f.outside, join(f.cwd, "figures/linked_outside"));
	await writeFile(join(f.outside, "hard_src.md"), "outside hardlink\n", "utf8");
	await link(join(f.outside, "hard_src.md"), join(f.cwd, "figures/hardlinked.md"));
	await writeFile(join(f.cwd, "figures/oversized.csv"), "");
	await truncate(join(f.cwd, "figures/oversized.csv"), MAX_WORKSPACE_SOURCE_BYTES + 1);

	const assertNoHostPathLeak = (fn: () => unknown, expected: string) => {
		try {
			fn();
			expect.unreachable(`expected throw matching ${expected}`);
		} catch (error) {
			const message = (error as Error).message;
			expect(message).toContain(expected);
			expect(message).not.toContain(f.root);
			expect(message).not.toContain(f.cwd);
		}
	};

	assertNoHostPathLeak(
		() => collectWorkspaceSourceReceipts(f.cwd, ["figures/linked_outside/escaped_in_dir.md"]),
		"escapes",
	);
	assertNoHostPathLeak(() => collectWorkspaceSourceReceipts(f.cwd, ["figures/hardlinked.md"]), "hardlinked");
	assertNoHostPathLeak(
		() => collectWorkspaceSourceReceipts(f.cwd, ["figures/oversized.csv"]),
		"maximum allowed size",
	);

	if (process.platform !== "win32") {
		const fifoPath = join(f.cwd, "figures/pipe.txt");
		execFileSync("mkfifo", [fifoPath]);
		assertNoHostPathLeak(() => collectWorkspaceSourceReceipts(f.cwd, ["figures/pipe.txt"]), "regular file");
	}
});

it("rejects kind-tampering bypass of immutableWikiProposalHash and preserves workspace kind on merge", async () => {
	const f = await createSecurityFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
		path: "Wiki/hash-guard.md",
		title: "Hash Guard",
		markdown: "Guard workspace source integrity.",
		rationale: "Check hash and merge invariants.",
		workspace_sources: ["Library/Papers/verified.md"],
	});
	const pendingPath = `${f.binding.vaultId}/wiki-review/pending/${staged.id}.json`;
	const stored = await f.io.state.read(pendingPath);
	if (!stored) throw new Error("Expected pending proposal");
	const original = stored.value as Record<string, unknown>;

	// Mutating kind from "workspace" to "vault" without rehashing must fail immutableWikiProposalHash
	const kindTampered = {
		...original,
		sources: [{ ...(original.sources as Record<string, unknown>[])[0], kind: "vault" }],
	};
	await f.io.state.write(pendingPath, kindTampered, stored.version);
	await expect(f.wiki.previewWikiProposal(f.service, staged.id, "alpha")).rejects.toThrow("content changed");
	const autoAfterTamper = await f.wiki.autoApplyWikiProposal(
		f.service,
		staged.id,
		"alpha",
		staged.proposalHash,
	);
	expect(autoAfterTamper).toMatchObject({
		status: "pending",
		reason: expect.stringContaining("content changed"),
	});

	// Restore valid proposal and verify mergeWikiProposal with colliding path preserves workspace source
	const refreshed = await f.io.state.read(pendingPath);
	await f.io.state.write(pendingPath, original, refreshed?.version ?? null);
	const merged = await f.wiki.mergeWikiProposal(f.service, "ticket-1", f.cwd, staged.id, {
		markdown: "Merged Vault evidence.",
		rationale: "Add Vault note of same relative path.",
		source_paths: ["Library/Papers/verified.md"],
	});
	expect(merged.sources).toHaveLength(2);
	expect(merged.sources.some((s: { kind?: string }) => s.kind === "workspace")).toBe(true);
	// Pure-new K1 note with validated workspace + Vault sources auto-applies
	const autoAfterMerge = await f.wiki.autoApplyWikiProposal(
		f.service,
		merged.id,
		"alpha",
		merged.proposalHash,
	);
	expect(autoAfterMerge).toMatchObject({
		status: "applied",
		tier: "K1",
		autoApplied: true,
	});
});

it("keeps workspace-sourced updates to existing Wiki pages as K3 requiring human review", async () => {
	const f = await createSecurityFixture("automatic");
	const existing = "# Existing Guard\n\nHuman notes.\n";
	await writeFile(join(f.vault, "Wiki/hash-guard.md"), existing, "utf8");
	const existingService = {
		...f.service,
		async evidenceReceipts(_ticket: string, _cwd: string, paths: string[]) {
			return {
				project: "alpha",
				sources: paths.map((p) => ({
					path: p,
					hash: sha256(p === "Wiki/hash-guard.md" ? existing : "# Vault Paper\nVerified note.\n"),
					startLine: 1,
					endLine: 2,
					excerptHash: sha256(p === "Wiki/hash-guard.md" ? existing : "# Vault Paper\nVerified note.\n"),
					paperDois: [] as string[],
				})),
			};
		},
	};
	const existingStaged = await f.wiki.stageWikiProposal(existingService, "ticket-1", f.cwd, {
		path: "Wiki/hash-guard.md",
		title: "Hash Guard",
		markdown: "Attempted workspace-sourced overwrite of existing page.",
		rationale: "Existing page + workspace_sources must stay K3.",
		workspace_sources: ["Library/Papers/verified.md"],
	});
	expect(existingStaged.tier).toBe("K3");
	const existingAuto = await f.wiki.autoApplyWikiProposal(
		existingService,
		existingStaged.id,
		"alpha",
		existingStaged.proposalHash,
	);
	expect(existingAuto).toMatchObject({
		status: "pending",
		reason: expect.stringContaining("human review"),
	});
});

it("blocks Windows reserved device names, mid-path NTFS ADS colons, Default_Ignorable/line-sep Unicode, and SSH key variants", () => {
	const carbonR1Adversarial = [
		"CON.md",
		"PRN.txt",
		"AUX.json",
		"NUL.txt",
		"COM0.txt",
		"COM1.txt",
		"COM9.md",
		"LPT0.csv",
		"LPT1.csv",
		"CONIN$.txt",
		"CONOUT$.txt",
		"figures/CON.png",
		"CON/notes.md",
		"con.notes.md",
		"COM\u00B9.txt",
		"LPT\u00B2.csv",
		"figures/safe.png:hidden_stream.txt",
		"file:/etc/hosts.txt",
		"data:text/plain,hello.md",
		"sec\u034Fret.txt",
		"\u034F.git/config.txt",
		"cred\u034Fentials.json",
		"kube\u034Fconfig.yaml",
		"sec\uFE00ret.txt",
		"sec\u3164ret.txt",
		"notes/line1\u2028- injected.md",
		"notes/line1\u2029- injected.md",
		"id-ed25519.txt",
		"id-rsa.txt",
		"id-ecdsa.txt",
		"id-dsa.txt",
		"idEd25519.txt",
		"idRsa.txt",
		"idED25519.txt",
		"idrsa.txt",
	];
	for (const bad of carbonR1Adversarial) {
		expect(() => validateWorkspaceSourcePath(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow();
	}
	expect(() => validateWorkspaceSourcePath("data/key_genes.csv")).not.toThrow();
	expect(() => validateWorkspaceSourcePath("data/id_mapping.csv")).not.toThrow();
});

it("fails closed when persisted proposal JSON is tampered with empty sources: [] or >12 sources", async () => {
	expect(hasNonVaultSource([])).toBe(true);
	expect(hasNonVaultSource(null)).toBe(true);
	expect(hasNonVaultSource(Array.from({ length: 13 }, () => ({ kind: "vault" })))).toBe(true);

	const f = await createSecurityFixture("automatic");
	const staged = await f.wiki.stageWikiProposal(f.service, "ticket-1", f.cwd, {
		path: "Wiki/empty-sources-tamper.md",
		title: "Empty Sources Tamper",
		markdown: "Should never auto-apply when sources are stripped.",
		rationale: "Carbon R1 empty sources tamper test.",
		workspace_sources: ["Library/Papers/verified.md"],
	});
	const pendingPath = `${f.binding.vaultId}/wiki-review/pending/${staged.id}.json`;
	const stored = await f.io.state.read(pendingPath);
	if (!stored) throw new Error("Expected pending proposal");
	const tampered: Record<string, unknown> = {
		...(stored.value as Record<string, unknown>),
		sources: [],
	};
	tampered.proposalHash = immutableWikiProposalHash(tampered as never);
	await f.io.state.write(pendingPath, tampered, stored.version);

	await expect(f.wiki.previewWikiProposal(f.service, staged.id, "alpha")).rejects.toThrow(
		"Invalid Wiki proposal sources",
	);
	const listed = await f.wiki.listWikiProposals(f.service, "alpha");
	expect(listed.items).toHaveLength(0);
	expect(listed.problems).toEqual([
		expect.objectContaining({ id: staged.id, error: "Invalid Wiki proposal sources" }),
	]);
	const autoAttempt = await f.wiki.autoApplyWikiProposal(
		f.service,
		staged.id,
		"alpha",
		String(tampered.proposalHash),
	);
	expect(autoAttempt).toMatchObject({
		id: staged.id,
		status: "pending",
		reason: expect.stringContaining("Invalid Wiki proposal sources"),
	});
	await expect(readFile(join(f.vault, "Wiki/empty-sources-tamper.md"), "utf8")).rejects.toHaveProperty(
		"code",
		"ENOENT",
	);
});
