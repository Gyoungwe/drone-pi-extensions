import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { knowledge, sessions, setPluginRuntime } from "../test/setup";
import { KnowledgePage } from "./entry";
import { en as nativeKnowledgeEn, zh as nativeKnowledgeZh } from "./native-copy";

afterEach(cleanup);

/** An index whose notes all belong to other projects: the shared scope has nothing to list. */
function open(project: string | null) {
	const overview = {
		state: "bound",
		binding: { vaultId: "vault", revision: 2, label: "Library" },
		project,
		index: { revision: 8, coverage: "ready", noteCount: 3, pendingChanges: 0, lastReconciledAt: null },
		recentNotes: [],
	};
	const recent = {
		revision: 8,
		bindingRevision: 2,
		project,
		groups: { paper: [], software: [], method: [], idea: [] },
		counts: { paper: 0, software: 0, method: 0, idea: 0, other: 0 },
	};
	sessions.setState({ activeSessionId: "session-a", cwd: project });
	knowledge.setState({ dialog: null });
	setPluginRuntime({
		invoke: async (operation: string) => {
			if (operation === "overview") return overview;
			if (operation === "recentByCategory") return recent;
			throw new Error(`Unexpected operation ${operation}`);
		},
		subscribe: () => () => undefined,
	});
	render(<KnowledgePage />);
}

it("explains that only shared notes are listed when no project is open", async () => {
	open(null);
	await screen.findByRole("tab", { name: "全部 0" });
	expect(await screen.findByText(nativeKnowledgeZh.noRecentShared)).toBeDefined();
	expect(screen.queryByText(nativeKnowledgeZh.noRecent)).toBeNull();
});

it("keeps the plain empty message inside a project", async () => {
	open("/alpha");
	await screen.findByRole("tab", { name: "全部 0" });
	expect(await screen.findByText(nativeKnowledgeZh.noRecent)).toBeDefined();
	expect(screen.queryByText(nativeKnowledgeZh.noRecentShared)).toBeNull();
});

it("ships the shared-only message in both languages", () => {
	expect(nativeKnowledgeEn.noRecentShared).toMatch(/shared notes/);
	expect(nativeKnowledgeZh.noRecentShared).toMatch(/共享笔记/);
});
