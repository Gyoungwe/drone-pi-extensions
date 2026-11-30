import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { services } from "../../test/setup";
import { knowledgeZh } from "./copy";
import { KnowledgeHome } from "./KnowledgeHome";

afterEach(cleanup);

const note = (path: string) => ({ path, title: path, kind: "note", updatedAt: 1 });
const shared = note("Library/Methods/assay.md");
const alpha = note("Projects/alpha/Methods/alpha.md");
const empty = { paper: 0, software: 0, method: 0, idea: 0, other: 0 };

/** The overview as ui-service builds it: index status covers every project, the rest one scope. */
function overview(project: string | null | undefined) {
	const scoped = project === "alpha";
	return {
		enabled: true,
		bound: true,
		scope: "application",
		cwd: null,
		...(project === undefined ? {} : { project }),
		legacyProjectVault: null,
		flow: null,
		binding: { revision: 1, vault: "/vault", vaultId: "a".repeat(24) },
		// Status counts every note in the Vault: shared method, alpha method and beta software.
		index: { noteCount: 3, categoryCounts: { ...empty, method: 2, software: 1 } },
		recentNotes: scoped ? [shared, alpha] : [shared],
		recentByCategory: { paper: [], software: [], method: scoped ? [shared, alpha] : [shared], idea: [] },
		recentCategoryCounts: { ...empty, method: scoped ? 2 : 1 },
	};
}

async function renderHome(project: string | null | undefined) {
	services.getKnowledgeOverview = async () => overview(project);
	services.getKnowledgeReviews = async () => ({ items: [], total: 0, offset: 0, nextOffset: null });
	services.getKnowledgeGraph = async () => ({ nodes: [], edges: [], totalNotes: 0 });
	services.getDailyDiscovery = async () => null;
	await act(async () => {
		render(<KnowledgeHome cwd={null} sessionId={null} />);
	});
}

function tab(label: string) {
	return screen.getByRole("tab", { name: new RegExp(`^${label} `) });
}

function tabCount(label: string) {
	return Number(tab(label).textContent?.split(" ").pop());
}

async function listed(label: string) {
	await act(async () => {
		fireEvent.click(tab(label));
	});
	const section = screen.getByRole("region", { name: knowledgeZh.homeRecentDeposits });
	return within(section).queryAllByRole("listitem").length;
}

describe("knowledge home category tabs", () => {
	for (const project of [undefined, null, "", "alpha"]) {
		it(`counts the same scope the list shows (project ${JSON.stringify(project)})`, async () => {
			await renderHome(project);
			for (const label of [
				knowledgeZh.homeCategoryAll,
				knowledgeZh.homeCategoryMethod,
				knowledgeZh.homeCategorySoftware,
			])
				expect(await listed(label), label).toBe(tabCount(label));
		});
	}

	it("shows only shared notes without a project and says why the list is empty", async () => {
		await renderHome(null);
		expect(tabCount(knowledgeZh.homeCategorySoftware)).toBe(0);
		expect(tabCount(knowledgeZh.homeCategoryMethod)).toBe(1);
		expect(await listed(knowledgeZh.homeCategorySoftware)).toBe(0);
		expect(screen.getByText(knowledgeZh.noProject)).toBeDefined();
		expect(screen.queryByText(knowledgeZh.homeRecentEmpty)).toBeNull();
		expect(document.body.textContent).not.toContain("Projects/");
	});

	it("keeps the plain empty message inside a project", async () => {
		await renderHome("alpha");
		expect(await listed(knowledgeZh.homeCategorySoftware)).toBe(0);
		expect(screen.getByText(knowledgeZh.homeRecentEmpty)).toBeDefined();
		expect(screen.queryByText(knowledgeZh.noProject)).toBeNull();
	});
});
