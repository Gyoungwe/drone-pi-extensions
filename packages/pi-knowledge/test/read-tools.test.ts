import { expect, it, vi } from "vitest";
import type { KnowledgeNoteLinksResponse } from "../src/core/service-types.js";
import { createKnowledgeReadTool, createKnowledgeSearchTool } from "../src/extension/read-tools.js";

function setup(requestResult: KnowledgeNoteLinksResponse = { outgoing: [], incoming: [] }) {
	const request = vi.fn(async (operation: string, input: unknown) => {
		if (operation !== "noteLinks") throw new Error(`Unexpected operation ${operation}`);
		return requestResult;
	});
	const service = {
		search: vi.fn(async () => ({ revision: 1, hits: [] })),
		read: vi.fn(async (_ticket: string, _cwd: string, options: { path: string }) => ({
			path: options.path,
			hash: "a".repeat(64),
			text: "# Alpha",
			startLine: 1,
			endLine: 1,
			missing: false,
		})),
		request,
	};
	const turn = {
		service,
		ticket: "ticket",
		binding: {
			version: 1 as const,
			vault: "/vault",
			vaultId: "vault",
			revision: 3,
			profile: "hybrid" as const,
			depositMode: "verified" as const,
			subagentPolicy: "none" as const,
			updatedAt: new Date(0).toISOString(),
		},
		project: "project-alpha",
	};
	const tool = createKnowledgeReadTool({
		ensureTurn: async () => turn,
		toolBudget: { consume: () => null },
	});
	const search = createKnowledgeSearchTool({
		ensureTurn: async () => turn,
		toolBudget: { consume: () => null },
	});
	return { tool, search, service, request };
}

it("passes the active project when reading links", async () => {
	const { tool, request } = setup({
		outgoing: [{ path: "Library/b.md", title: "B", exists: true }],
		incoming: [],
	});
	const result = await tool.execute("id", { path: "Library/alpha.md" }, undefined, undefined, {
		cwd: "/workspace",
	});
	expect(request).toHaveBeenCalledWith("noteLinks", { path: "Library/alpha.md", project: "project-alpha" });
	expect("links" in result.details ? result.details.links : undefined).toEqual({
		outgoing: [{ path: "Library/b.md", title: "B" }],
		backlinks: [],
	});
});

it("surfaces link read failure instead of silently hiding a partial receipt", async () => {
	const { tool } = setup();
	await expect(
		tool.execute("id", { path: "Library/alpha.md" }, undefined, undefined, { cwd: "/workspace" }),
	).resolves.toMatchObject({ details: { links: { outgoing: [], backlinks: [] } } });
	const failing = setup();
	failing.request.mockRejectedValueOnce(new Error("index unavailable"));
	await expect(
		failing.tool.execute("id", { path: "Library/alpha.md" }, undefined, undefined, { cwd: "/workspace" }),
	).rejects.toThrow("index unavailable");
});

it("carries a search scope into the note and backlink reads that follow it", async () => {
	const { tool, search, service, request } = setup();
	await search.execute(
		"search-id",
		{ query: "orchid", scope_mode: "project-only", project_aliases: ["Projects/project-old"] },
		undefined,
		undefined,
		{ cwd: "/workspace" },
	);
	await tool.execute("read-id", { path: "Projects/project-alpha/note.md" }, undefined, undefined, {
		cwd: "/workspace",
	});

	expect(service.read).toHaveBeenCalledWith(
		"ticket",
		"/workspace",
		expect.objectContaining({
			path: "Projects/project-alpha/note.md",
			scopeMode: "project-only",
			projectAliases: ["project-old"],
		}),
	);
	expect(request).toHaveBeenCalledWith(
		"noteLinks",
		expect.objectContaining({
			path: "Projects/project-alpha/note.md",
			scopeMode: "project-only",
			projectAliases: ["project-old"],
		}),
	);
});

it("does not mutate the active read scope when a search alias is rejected", async () => {
	const { tool, search, service } = setup();
	await search.execute(
		"search-id",
		{ query: "orchid", scope_mode: "project-only", project_aliases: ["project-old"] },
		undefined,
		undefined,
		{ cwd: "/workspace" },
	);
	await expect(
		search.execute(
			"bad-search-id",
			{ query: "orchid", scope_mode: "all", project_aliases: ["../OtherProject"] },
			undefined,
			undefined,
			{ cwd: "/workspace" },
		),
	).rejects.toThrow("Invalid project alias");
	await tool.execute("read-id", { path: "Projects/project-old/note.md" }, undefined, undefined, {
		cwd: "/workspace",
	});

	expect(service.read).toHaveBeenLastCalledWith(
		"ticket",
		"/workspace",
		expect.objectContaining({ scopeMode: "project-only", projectAliases: ["project-old"] }),
	);
});
