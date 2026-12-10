import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { createKnowledgeIndexRuntime } from "../src/core/index-runtime.js";
import { createLocalKnowledgeIndexFiles } from "../src/core/index-runtime-local.js";
import type { KnowledgeIndexTransport } from "../src/core/index-runtime-ports.js";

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
		["Projects/project-b/b.md", "# Canopy record B\nCanary scope orchid."],
		["Library/v0.1.17-release.md", "# Canopy release\nCanary scope orchid."],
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
		const withoutAlias = await index.request<{ hits: Array<{ path: string }> }>("search", {
			query: "canary scope orchid",
			project: "project-b",
			scopeMode: "project-only",
			limit: 8,
		});
		expect(withoutAlias.hits.map((hit) => hit.path)).toEqual(["Projects/project-b/b.md"]);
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
		const all = await index.request<{ hits: Array<{ path: string }> }>("search", {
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
			{ scope: "project", matchedScope: "project-b", projectId: "project-b" },
			{ scope: "shared", matchedScope: "shared" },
		]);
		expect(result.hits.every((hit) => Number.isFinite(hit.lexicalScore))).toBe(true);
	} finally {
		await index.close();
		await rm(root, { recursive: true, force: true });
	}
});
