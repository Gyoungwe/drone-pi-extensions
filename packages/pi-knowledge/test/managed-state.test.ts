import { expect, it } from "vitest";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { createKnowledgeUi } from "../src/core/ui-state.js";
import type { WikiReviewPorts } from "../src/core/wiki-review-ports.js";

function stateStore() {
	const values = new Map<string, { value: unknown; version: string }>();
	let sequence = 0;
	const state: WikiReviewPorts["state"] = {
		async read(path) {
			return structuredClone(values.get(path) ?? null);
		},
		async write(path, value, expectedVersion) {
			if ((values.get(path)?.version ?? null) !== expectedVersion) throw new Error("state changed");
			values.set(path, { value: structuredClone(value), version: String(++sequence) });
		},
		async list() {
			return [];
		},
		async remove(path, expectedVersion) {
			if (values.get(path)?.version !== expectedVersion) throw new Error("state changed");
			values.delete(path);
		},
	};
	return { state, values };
}
const binding = {
	version: 1 as const,
	vault: "/actual-granted-vault",
	vaultId: "a".repeat(24),
	revision: 1,
	profile: "hybrid" as const,
	depositMode: "verified" as const,
	subagentPolicy: "none" as const,
	updatedAt: "2026-10-28",
};
/** The flow's search slot in its full shape; publication counts only `hits`. */
const searchHit = {
	query: "q",
	wikiOnly: false,
	hits: 1,
	complete: true,
	coverage: null,
	revision: 1,
	previews: [],
};

it("awaits metrics persistence and serializes two sessions without losing a counted answer", async () => {
	const { state } = stateStore();
	const ui = createKnowledgeUi(createKnowledgeRuntimeHost(), undefined, {
		read: () => state.read("answer-metrics.json"),
		write: (value, version) => state.write("answer-metrics.json", value, version),
	});
	const first = { sessionId: "first" },
		second = { sessionId: "second" };
	for (const context of [first, second]) {
		ui.beginKnowledgeFlow(context, binding);
		ui.updateKnowledgeFlow(context, { search: searchHit });
	}
	await Promise.all([
		ui.publicationKnowledgeFlow(first, { status: "released" }),
		ui.publicationKnowledgeFlow(second, { status: "released" }),
	]);
	expect((await state.read("answer-metrics.json"))?.value).toMatchObject({ answered: 2, total: 2, rate: 1 });
	await ui.publicationKnowledgeFlow(first, { status: "released" });
	expect((await state.read("answer-metrics.json"))?.value).toMatchObject({ answered: 2, total: 2 });
});

it("does not mark or double-count an answer when the authorized metrics write fails", async () => {
	const { state } = stateStore();
	let denied = true;
	const ui = createKnowledgeUi(createKnowledgeRuntimeHost(), undefined, {
		read: () => state.read("answer-metrics.json"),
		async write(value, version) {
			if (denied) throw new Error("write denied");
			await state.write("answer-metrics.json", value, version);
		},
	});
	const context = { sessionId: "failed" };
	ui.beginKnowledgeFlow(context, binding);
	ui.updateKnowledgeFlow(context, { search: searchHit });
	await expect(ui.publicationKnowledgeFlow(context, { status: "released" })).rejects.toThrow("write denied");
	expect(await state.read("answer-metrics.json")).toBeNull();
	denied = false;
	await ui.publicationKnowledgeFlow(context, { status: "released" });
	expect((await state.read("answer-metrics.json"))?.value).toMatchObject({ answered: 1, total: 1 });
});
