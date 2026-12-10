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
	const branch = [
		{ type: "message", message: { role: "user", content: "Find the orchid record" } },
		{
			type: "custom_message",
			message: { customType: "drone-route-hint", details: { domains: ["knowledge-base"] } },
		},
	];
	expect(isKnowledgeRequest(session(), "Find the orchid record", false, context(branch))).toBe(true);
});

it("adopts a positive recall gate and lets explicit harness no-knowledge decisions override local wording", () => {
	const positive = [
		{ type: "message", message: { role: "user", content: "Tell me about the papers" } },
		{ type: "custom", customType: "drone-context-recall", data: { recallGate: { needVault: true } } },
	];
	expect(isKnowledgeRequest(session(), "Tell me about the papers", false, context(positive))).toBe(true);

	const negative = [
		{ type: "message", message: { role: "user", content: "Search the literature" } },
		{
			type: "custom_message",
			message: { customType: "drone-route-hint", details: { domains: ["literature-web"] } },
		},
		{ type: "custom", customType: "drone-context-recall", data: { recallGate: { needVault: false } } },
	];
	expect(isKnowledgeRequest(session(), "Search the literature", false, context(negative))).toBe(false);
});

it("uses local knowledge wording only when no current-turn harness entry exists", () => {
	const previousTurn = [
		{
			type: "custom_message",
			message: { customType: "drone-route-hint", details: { domains: ["knowledge-base"] } },
		},
		{ type: "message", message: { role: "user", content: "A fresh ordinary question" } },
	];
	expect(isKnowledgeRequest(session(), "A fresh ordinary question", false, context(previousTurn))).toBe(
		false,
	);
	expect(isKnowledgeRequest(session(), "Please search papers", false, context([]))).toBe(true);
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
