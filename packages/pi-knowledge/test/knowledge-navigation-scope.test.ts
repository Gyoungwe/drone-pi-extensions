import { expect, it } from "vitest";
import { isKnowledgeRequest, recordNavigationFailure } from "../src/extension/knowledge-interface-turn.js";

function api() {
	return { deliveryContract: () => null };
}

function session() {
	return { api: api() };
}

type TestEntry = {
	type?: string;
	role?: string;
	customType?: string;
	details?: unknown;
	data?: unknown;
	message?: unknown;
};

function context(entries: TestEntry[]) {
	return { sessionManager: { getBranch: () => entries } };
}

it("adopts a current harness knowledge route even when local wording does not match", () => {
	const currentMessages = [
		{ role: "user", content: "Find the orchid record" },
		{ role: "custom", customType: "drone-route-hint", details: { domains: ["knowledge-base"] } },
	];
	expect(isKnowledgeRequest(session(), "Find the orchid record", false, context([]), currentMessages)).toBe(
		true,
	);
});

it("adopts a positive recall gate and lets explicit harness no-knowledge decisions override local wording", () => {
	const positive = [
		{ type: "message", message: { role: "assistant", content: "Previous answer" } },
		{ type: "message", message: { role: "user", content: "Tell me about the papers" } },
		{ type: "custom", customType: "drone-context-recall", data: { recallGate: { needVault: true } } },
	];
	expect(
		isKnowledgeRequest(session(), "Tell me about the papers", false, context(positive), [
			{ role: "user", content: "Tell me about the papers" },
		]),
	).toBe(true);

	const negative = [
		{ type: "custom", customType: "drone-context-recall", data: { recallGate: { needVault: false } } },
	];
	const negativeMessages = [
		{ role: "user", content: "Search the literature" },
		{ role: "custom", customType: "drone-route-hint", details: { domains: ["literature-web"] } },
	];
	expect(
		isKnowledgeRequest(session(), "Search the literature", false, context(negative), negativeMessages),
	).toBe(false);

	const staleRecall = [
		{ type: "message", message: { role: "assistant", content: "Previous answer" } },
		{ type: "custom", customType: "drone-context-recall", data: { recallGate: { needVault: true } } },
		{ type: "message", message: { role: "user", content: "Search the literature" } },
	];
	expect(
		isKnowledgeRequest(session(), "Search the literature", false, context(staleRecall), negativeMessages),
	).toBe(false);
});

it("reads branch route hints only after the current turn user message", () => {
	const currentBranch = [
		{ type: "message", message: { role: "assistant", content: "Previous answer" } },
		{ type: "message", message: { role: "user", content: "What did the orchid record say?" } },
		{
			type: "custom",
			customType: "drone-route-hint",
			details: { domains: ["knowledge-base"] },
		},
	];
	expect(
		isKnowledgeRequest(session(), "What did the orchid record say?", false, context(currentBranch), [
			{ role: "user", content: "What did the orchid record say?" },
		]),
	).toBe(true);

	const staleBranch = [
		{
			type: "custom",
			customType: "drone-route-hint",
			details: { domains: ["knowledge-base"] },
		},
		{ type: "message", message: { role: "user", content: "Previous question" } },
		{ type: "message", message: { role: "assistant", content: "Previous answer" } },
		{ type: "message", message: { role: "user", content: "An ordinary current question" } },
	];
	expect(
		isKnowledgeRequest(session(), "An ordinary current question", false, context(staleBranch), [
			{ role: "user", content: "An ordinary current question" },
		]),
	).toBe(false);
});

it("uses local knowledge wording only when no current-turn harness entry exists", () => {
	const previousTurn = [
		{
			type: "custom_message",
			message: { customType: "drone-route-hint", details: { domains: ["knowledge-base"] } },
		},
		{ type: "custom", customType: "drone-context-recall", data: { recallGate: { needVault: true } } },
		{ type: "message", message: { role: "user", content: "A fresh ordinary question" } },
		{ type: "message", message: { role: "assistant", content: "Previous answer" } },
	];
	expect(
		isKnowledgeRequest(session(), "A fresh ordinary question", false, context(previousTurn), [
			{ role: "user", content: "A fresh ordinary question" },
		]),
	).toBe(false);
	expect(isKnowledgeRequest(session(), "Please search papers", false, context([]))).toBe(true);
});

it("reads the route returned by the current before-agent-start hook", () => {
	const currentRoute = [
		{ role: "user", content: "Find the orchid record" },
		{
			role: "custom",
			customType: "drone-route-hint",
			details: { domains: ["knowledge-base"] },
		},
	];
	const currentNoKnowledgeRoute = [
		{ role: "user", content: "Search the literature" },
		{
			role: "custom",
			customType: "drone-route-hint",
			details: { domains: ["literature-web"] },
		},
	];
	expect(isKnowledgeRequest(session(), "Find the orchid record", false, context([]), currentRoute)).toBe(
		true,
	);
	expect(
		isKnowledgeRequest(session(), "Search the literature", false, context([]), currentNoKnowledgeRoute),
	).toBe(false);
});

it("records only a bounded error kind when navigation preparation fails", () => {
	const entries: Array<{ customType: string; data: unknown }> = [];
	const session = {
		pi: { appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }) },
		navigationErrorRecorded: false,
		navigationErrorKind: null,
		bootstrap: null,
	};
	recordNavigationFailure(session, new Error("sensitive query and /private/Vault path"));
	recordNavigationFailure(session, new Error("second error"));

	expect(entries).toEqual([
		{
			customType: "drone-knowledge-navigation",
			data: { v: 1, status: "error", errorKind: "prepare_failed" },
		},
	]);
	expect(JSON.stringify(entries)).not.toContain("private");
	expect(JSON.stringify(entries)).not.toContain("sensitive query");
});

it("classifies unavailable Vaults and timeouts with safe error enums", () => {
	const entries: unknown[] = [];
	const makeSession = () => ({
		pi: { appendEntry: (_customType: string, data: unknown) => entries.push(data) },
		navigationErrorRecorded: false,
		navigationErrorKind: null,
		bootstrap: null,
	});
	recordNavigationFailure(
		makeSession(),
		Object.assign(new Error("not configured"), { code: "vault-unavailable" }),
	);
	recordNavigationFailure(makeSession(), new Error("prepare deadline exceeded"));
	expect(entries).toEqual([
		{ v: 1, status: "error", errorKind: "vault_unavailable" },
		{ v: 1, status: "error", errorKind: "timeout" },
	]);
});
