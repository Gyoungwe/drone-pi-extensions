import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { createKnowledgeIndexRuntime } from "../src/core/index-runtime.js";
import { createLocalKnowledgeIndexFiles } from "../src/core/index-runtime-local.js";
import type { KnowledgeIndexTransport } from "../src/core/index-runtime-ports.js";
import {
	annotateSearchHit,
	normalizeProjectAliases,
	prioritizeSearchHits,
	scopeAllows,
} from "../src/core/index-search-scope.js";

async function openIndex(database: string, vault: string) {
	const transport: {
		receive?: Parameters<KnowledgeIndexTransport["onMessage"]>[0];
		reply?: { id: number; result?: unknown; error?: string };
	} = {};
	const runtime = await createKnowledgeIndexRuntime(
		{ database, backgroundReconcile: false },
		{ ...createLocalKnowledgeIndexFiles(vault), watch: null },
		{
			onMessage(handler) {
				transport.receive = handler;
			},
			close: () => undefined,
			send(message) {
				if ("id" in message) transport.reply = message as typeof transport.reply;
			},
		},
	);
	return {
		close: () => runtime.close(),
		async request<Result>(op: string, args: Record<string, unknown>): Promise<Result> {
			if (!transport.receive) throw new Error("The index never registered a request handler");
			await transport.receive({ id: 1, op, args });
			const reply = transport.reply;
			delete transport.reply;
			if (reply?.error) throw new Error(reply.error);
			return reply?.result as Result;
		},
	};
}

async function seededIndex() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-scope-")));
	const vault = join(root, "Vault");
	const database = join(root, "index.sqlite");
	const notes = [
		["Projects/project-a/a.md", "# Canopy record A\nCanary scope orchid."],
		[
			"Projects/project-b/b.md",
			"# Canopy record B\nCanary scope orchid.\n[[Library/v0.1.17-release]]\n[[Projects/project-a/a]]",
		],
		["Library/v0.1.17-release.md", "# Canopy release\nCanary scope orchid.\n[[Projects/project-b/b]]"],
	] as const;
	for (const [path, body] of notes) {
		const file = join(vault, path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, body);
	}
	const index = await openIndex(database, vault);
	await index.request("reconcile", { force: true });
	return { root, index };
}

it("project-only excludes other projects and shared release notes, except explicit project aliases", async () => {
	const { root, index } = await seededIndex();
	try {
		await index.request("enqueueNavigation", { project: "project-b" });
		const withoutAlias = await index.request<{ hits: Array<{ path: string }> }>("search", {
			query: "canary scope orchid",
			project: "project-b",
			scopeMode: "project-only",
			limit: 8,
		});
		expect(withoutAlias.hits.map((hit) => hit.path)).toEqual(["Projects/project-b/b.md"]);
		const scopedPending = await index.request<{
			pendingMaintenance: Array<{ path: string }>;
		}>("search", {
			query: "canary scope orchid",
			project: "project-b",
			scopeMode: "project-only",
			limit: 8,
		});
		expect(scopedPending.pendingMaintenance.map((item) => item.path)).toEqual([
			"Projects/project-b/Index.md",
			"Projects/project-b/b.md",
		]);
		const compatibility = await index.request<{ hits: Array<{ path: string }> }>("search", {
			query: "canary scope orchid",
			project: "project-b",
			limit: 8,
		});
		expect(compatibility.hits.map((hit) => hit.path).sort()).toEqual([
			"Library/v0.1.17-release.md",
			"Projects/project-b/b.md",
		]);

		const withAlias = await index.request<{ hits: Array<{ path: string }> }>("search", {
			query: "canary scope orchid",
			project: "project-b",
			projectAliases: ["Projects/project-a"],
			scopeMode: "project-only",
			limit: 8,
		});
		expect(withAlias.hits.map((hit) => hit.path).sort()).toEqual([
			"Projects/project-a/a.md",
			"Projects/project-b/b.md",
		]);
		const all = await index.request<{
			hits: Array<{ path: string; scope: string; matchedScope: string; projectId?: string }>;
		}>("search", {
			query: "canary scope orchid",
			project: "project-b",
			scopeMode: "all",
			limit: 8,
		});
		expect(all.hits.map((hit) => hit.path).sort()).toEqual([
			"Library/v0.1.17-release.md",
			"Projects/project-a/a.md",
			"Projects/project-b/b.md",
		]);
		expect(all.hits.find((hit) => hit.path === "Projects/project-a/a.md")).toMatchObject({
			scope: "project",
			matchedScope: "other-project",
			projectId: "project-a",
		});
		expect(all.hits.find((hit) => hit.path === "Projects/project-b/b.md")).toMatchObject({
			matchedScope: "project",
			projectId: "project-b",
		});
	} finally {
		await index.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("project-first puts project hits before shared fallback and labels matched scope and lexical score", async () => {
	const { root, index } = await seededIndex();
	try {
		const result = await index.request<{
			hits: Array<{
				path: string;
				scope: string;
				matchedScope: string;
				projectId?: string;
				lexicalScore: number;
			}>;
		}>("search", {
			query: "canary scope orchid",
			project: "project-b",
			scopeMode: "project-first",
			limit: 3,
		});

		expect(result.hits.map((hit) => hit.path)).toEqual([
			"Projects/project-b/b.md",
			"Library/v0.1.17-release.md",
		]);
		expect(result.hits).toMatchObject([
			{ scope: "project", matchedScope: "project", projectId: "project-b" },
			{ scope: "shared", matchedScope: "shared" },
		]);
		expect(result.hits.every((hit) => Number.isFinite(hit.lexicalScore))).toBe(true);
		const projectOnlyLimit = await index.request<{ hits: Array<{ path: string }> }>("search", {
			query: "canary scope orchid",
			project: "project-b",
			scopeMode: "project-first",
			limit: 1,
		});
		expect(projectOnlyLimit.hits.map((hit) => hit.path)).toEqual(["Projects/project-b/b.md"]);
	} finally {
		await index.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("rejects malformed scope requests and traversal aliases before querying", async () => {
	const { root, index } = await seededIndex();
	try {
		await expect(
			index.request("search", {
				query: "canary scope orchid",
				project: "project-b",
				scopeMode: "project-everything",
			}),
		).rejects.toThrow(/scope mode/i);

		for (const alias of [
			"../OtherProject",
			"Projects/foo/../bar",
			"/Vault/Projects/foo",
			"",
			"Projects/FOO",
			"Projects/foo\\..\\bar",
		]) {
			await expect(
				index.request("search", {
					query: "canary scope orchid",
					project: "project-b",
					scopeMode: "project-only",
					projectAliases: [alias],
				}),
			).rejects.toThrow(/project alias/i);
		}
		await expect(
			index.request("search", {
				query: "canary scope orchid",
				project: "project-b",
				scopeMode: "project-only",
				projectAliases: Array.from({ length: 33 }, (_, index) => `project-${index}`),
			}),
		).rejects.toThrow(/project alias/i);
	} finally {
		await index.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("rejects sparse alias arrays and normalizes invalid lexical scores to finite values", () => {
	const sparse = Array(2) as string[];
	sparse[1] = "project-a";
	expect(() => normalizeProjectAliases(sparse)).toThrow("Invalid project alias");
	const invalidScore = annotateSearchHit({
		path: "Projects/project-a/note.md",
		rank: Number.POSITIVE_INFINITY,
	});
	const semanticOnly = annotateSearchHit({
		path: "Library/shared.md",
		rank: Number.NaN,
		lexicalScore: Number.NEGATIVE_INFINITY,
	});
	expect(invalidScore.lexicalScore).toBeUndefined();
	expect(semanticOnly.lexicalScore).toBeUndefined();
	expect(JSON.stringify(invalidScore)).not.toContain("lexicalScore");
});

it("keeps project-first hits ahead of higher-ranked shared candidates before applying the limit", () => {
	const hits = prioritizeSearchHits(
		[
			{ path: "Library/shared.md", rank: -1, lexicalScore: -1 },
			{ path: "Projects/project-a/a.md", rank: -0.1, lexicalScore: -0.1 },
			{ path: "Projects/project-b/b.md", rank: -0.2, lexicalScore: -0.2 },
		],
		"project-first",
		"project-b",
		["project-a"],
		1,
	);
	expect(hits.map((hit) => hit.path)).toEqual(["Projects/project-a/a.md"]);
});

it("matches project scopes exactly instead of accepting prefix collisions", () => {
	expect(scopeAllows("Projects/foobar/note.md", "project-only", "foo", undefined)).toBe(false);
	expect(scopeAllows("Projects/foo/note.md", "project-only", "foobar", ["foo"])).toBe(true);
});

it("applies project-only scope to direct reads, links, and graph neighbors", async () => {
	const { root, index } = await seededIndex();
	try {
		const args = { project: "project-b", scopeMode: "project-only" };
		await expect(index.request("read", { path: "Library/v0.1.17-release.md", ...args })).rejects.toThrow(
			/scope/i,
		);
		const links = await index.request<{
			outgoing: Array<{ path: string }>;
			incoming: Array<{ path: string }>;
		}>("noteLinks", { path: "Projects/project-b/b.md", ...args });
		expect(links.outgoing.map((link) => link.path)).not.toContain("Library/v0.1.17-release.md");
		expect(links.outgoing.map((link) => link.path)).not.toContain("Projects/project-a/a.md");
		expect(links.incoming.map((link) => link.path)).not.toContain("Library/v0.1.17-release.md");
		const aliasLinks = await index.request<{ outgoing: Array<{ path: string }> }>("noteLinks", {
			path: "Projects/project-b/b.md",
			project: "project-b",
			scopeMode: "project-only",
			projectAliases: ["project-a"],
		});
		expect(aliasLinks.outgoing.map((link) => link.path)).toEqual(["Projects/project-a/a.md"]);
		const graph = await index.request<{ items: Array<{ path: string }> }>("graphNeighbors", {
			paths: ["Projects/project-b/b.md"],
			perSeed: 8,
			...args,
		});
		expect(graph.items).toEqual([]);
	} finally {
		await index.close();
		await rm(root, { recursive: true, force: true });
	}
});
