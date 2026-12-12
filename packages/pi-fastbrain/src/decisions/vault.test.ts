import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { collectProjectVaultCandidates } from "./vault.js";
import type { RecallCandidatesRequest } from "./vault-candidates.js";

function request(
	query: string,
	add: (items: readonly unknown[]) => void,
	projectTags: readonly string[] = [],
): RecallCandidatesRequest {
	return {
		v: 1,
		query,
		projectTrusted: true,
		projectTags,
		needVault: true,
		needSessionRecall: false,
		needTemporal: false,
		limit: 12,
		add: add as RecallCandidatesRequest["add"],
	};
}

async function withTempDirectory(prefix: string, action: (base: string) => Promise<void>): Promise<void> {
	const base = mkdtempSync(join(tmpdir(), prefix));
	try {
		await action(base);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

function projectSearchQuery(base: string, project: string, alias: string) {
	return vi.fn(async (action: string, _input: unknown, cwd?: string) => {
		if (action === "binding") return { bound: true, revision: 4 };
		const root = cwd === realpathSync(project) ? realpathSync(project) : realpathSync(alias);
		return {
			hits: [
				{
					id: root === realpathSync(project) ? "owned" : "alias-owned",
					title: "本项目记录",
					path: join(root, "analysis.md"),
					scope: "project",
				},
				{
					id: "unscoped-current",
					title: "缺少范围标记 canary",
					path: join(root, "analysis.md"),
				},
				{
					id: "tagged",
					title: "未验证项目标签记录",
					path: "relative/notes.md",
					projectTag: "project:project-a",
				},
				{
					id: "wrong-scope",
					title: "其他项目 canary",
					path: join(base, "project-z", "canary.md"),
					scope: "project",
				},
				{
					id: "prefix-collision",
					title: "前缀相撞 canary",
					path: join(`${project}-extra`, "canary.md"),
					scope: "project",
				},
				{
					id: "symlink-escape",
					title: "符号链接逃逸 canary",
					path: join(root, "escape", "canary.md"),
					scope: "project",
				},
				{ id: "foreign-release", title: "v0.1.17 发布说明", path: join(base, "RELEASE-NOTES.md") },
				{ id: "foreign-domain-tag", title: "外项目分析记录", projectTag: "domain:data-compute" },
			],
		};
	});
}

async function checkProjectAliasIsolation(base: string): Promise<void> {
	const project = join(base, "project-a");
	const alias = join(base, "topic-b");
	const outside = join(base, "outside-project");
	mkdirSync(project);
	mkdirSync(alias);
	mkdirSync(outside);
	writeFileSync(join(project, "analysis.md"), "owned");
	writeFileSync(join(alias, "analysis.md"), "alias");
	writeFileSync(join(outside, "canary.md"), "foreign");
	symlinkSync(outside, join(project, "escape"));
	const query = projectSearchQuery(base, project, alias);
	const add = vi.fn();
	const setHasVault = vi.fn();
	await collectProjectVaultCandidates(
		{ query } as never,
		realpathSync(project),
		{
			...request("肺肠轴靶标", add, ["project:project-a", "domain:data-compute"]),
			setHasVault,
		},
		{ projectTrusted: true, projectAliases: async () => [realpathSync(alias)] },
		() => false,
	);
	expect(query).toHaveBeenCalledWith(
		"search",
		expect.objectContaining({
			scopeMode: "project-only",
		}),
		realpathSync(project),
	);
	expect(add).toHaveBeenCalledWith(
		expect.arrayContaining([
			expect.objectContaining({ id: "owned", projectScoped: true }),
			expect.objectContaining({ id: "alias-owned", projectScoped: true }),
		]),
	);
	expect(JSON.stringify(add.mock.calls)).not.toContain("foreign-release");
	expect(JSON.stringify(add.mock.calls)).not.toContain("tagged");
	expect(JSON.stringify(add.mock.calls)).not.toContain("foreign-domain-tag");
	expect(JSON.stringify(add.mock.calls)).not.toContain("unscoped-current");
	expect(JSON.stringify(add.mock.calls)).not.toContain("wrong-scope");
	expect(JSON.stringify(add.mock.calls)).not.toContain("prefix-collision");
	expect(JSON.stringify(add.mock.calls)).not.toContain("symlink-escape");
	expect(setHasVault).toHaveBeenCalledWith(true);
}

async function checkExplicitSharedFallback(base: string): Promise<void> {
	const project = join(base, "project-a");
	mkdirSync(project);
	const query = vi.fn(async (action: string, _input?: unknown) => {
		if (action === "binding") return { bound: true, revision: 8 };
		if (query.mock.calls.filter(([name]) => name === "search").length === 1) return { hits: [] };
		return {
			hits: [
				{
					id: "shared",
					title: "通用统计知识",
					path: "Shared/stats.md",
					scope: "shared",
					matchedScope: "shared",
				},
				{
					id: "other-project",
					title: "其他项目文档",
					path: "Projects/other-1234/leak.md",
					scope: "project",
					matchedScope: "other-project",
					projectId: "other-1234",
				},
				{ id: "leak", title: "未标记文档", path: "LOCAL-VALIDATION.md" },
			],
		};
	});
	const add = vi.fn();
	await collectProjectVaultCandidates(
		{ query } as never,
		realpathSync(project),
		request("跨项目通用知识：统计方法", add),
		{ projectTrusted: true },
		() => false,
	);
	expect(
		query.mock.calls.some(
			([action, input]) =>
				action === "search" && (input as { scopeMode?: string }).scopeMode === "project-first",
		),
	).toBe(true);
	expect(add).toHaveBeenCalledWith([expect.objectContaining({ id: "shared" })]);
	expect(JSON.stringify(add.mock.calls)).not.toContain('"id":"leak"');
	expect(JSON.stringify(add.mock.calls)).not.toContain('"id":"other-project"');
}

async function checkVaultRelativeScopeHits(base: string): Promise<void> {
	const project = join(base, "project-a");
	mkdirSync(project);
	const query = vi.fn(async (action: string) => {
		if (action === "binding") return { vaultId: "v1", revision: 9, vault: join(base, "vault") };
		return {
			hits: [
				{
					id: "vault-project",
					title: "本项目肺肠轴笔记",
					path: "Projects/project-a-1234abcd/analysis.md",
					scope: "project",
					matchedScope: "project",
					projectId: "project-a-1234abcd",
					lexicalScore: 4.2,
				},
				{
					id: "vault-other-project",
					title: "跨项目污染笔记",
					path: "Projects/project-b-5678ef01/canary.md",
					scope: "project",
					matchedScope: "other-project",
					projectId: "project-b-5678ef01",
				},
				{
					id: "vault-traversal",
					title: "路径穿越 canary",
					path: "Projects/project-a-1234abcd/../project-b/canary.md",
					scope: "project",
					matchedScope: "project",
					projectId: "project-a-1234abcd",
				},
			],
		};
	});
	const add = vi.fn();
	await collectProjectVaultCandidates(
		{ query } as never,
		realpathSync(project),
		request("肺肠轴靶标", add),
		{ projectTrusted: true },
		() => false,
	);
	expect(add).toHaveBeenCalledWith([
		expect.objectContaining({
			id: "vault-project",
			path: "Projects/project-a-1234abcd/analysis.md",
			projectScoped: true,
		}),
	]);
	expect(JSON.stringify(add.mock.calls)).not.toContain("vault-other-project");
	expect(JSON.stringify(add.mock.calls)).not.toContain("vault-traversal");
}

it("filters cross-project files and searches the current project plus explicit aliases", () =>
	withTempDirectory("drone-vault-recall-", checkProjectAliasIsolation));

it("uses shared fallback only for explicit requests and filters unscoped results", () =>
	withTempDirectory("drone-vault-shared-", checkExplicitSharedFallback));

it("accepts pi-knowledge Vault-relative project hits and rejects other-project/traversal hits", () =>
	withTempDirectory("drone-vault-relative-", checkVaultRelativeScopeHits));
