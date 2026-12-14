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
		bootstrap: null as { content: string } | null,
	};
	recordNavigationFailure(session, new Error("sensitive query and /private/Vault path"));
	recordNavigationFailure(session, new Error("second error"));

	expect(entries).toEqual([
		{
			customType: "drone-knowledge-navigation",
			data: {
				v: 1,
				status: "error",
				errorKind: "prepare_failed",
				stage: "prepare",
				errorClass: "unknown",
				consecutiveCount: 1,
			},
		},
	]);
	expect(JSON.stringify(entries)).not.toContain("private");
	expect(JSON.stringify(entries)).not.toContain("sensitive query");
});

it("classifies unavailable Vaults, timeouts, stages, sanitized error classes, and aggregates consecutive failures per binding version", () => {
	const entries: unknown[] = [];
	const makeSession = (vaultId = "v1", revision = 1) => ({
		pi: { appendEntry: (_customType: string, data: unknown) => entries.push(data) },
		navigationErrorRecorded: false,
		navigationErrorKind: null,
		navigationErrorDetails: null,
		navigationFailureTracker: null,
		turnBinding: {
			vaultId,
			revision,
			vaultPath: "/secret/vault/path",
			scope: "application" as const,
		},
		bootstrap: null as { content: string } | null,
	});
	recordNavigationFailure(
		makeSession(),
		Object.assign(new Error("not configured"), { code: "vault-unavailable" }),
		"binding",
	);
	recordNavigationFailure(makeSession(), new Error("prepare deadline exceeded"), "prepare");
	recordNavigationFailure(
		makeSession(),
		Object.assign(new Error("aborted while reading /secret/vault/note.md"), { name: "AbortError" }),
		"cancelled",
	);

	expect(entries).toEqual([
		{
			v: 1,
			status: "error",
			errorKind: "vault_unavailable",
			stage: "binding",
			errorClass: "vault_unavailable",
			consecutiveCount: 1,
		},
		{
			v: 1,
			status: "error",
			errorKind: "timeout",
			stage: "prepare",
			errorClass: "timeout",
			consecutiveCount: 1,
		},
		{
			v: 1,
			status: "error",
			errorKind: "timeout",
			stage: "cancelled",
			errorClass: "cancelled",
			consecutiveCount: 1,
		},
	]);
});

it("aggregates consecutive identical navigation failures per binding version without leaking paths", () => {
	const entries: unknown[] = [];
	const shared = {
		pi: { appendEntry: (_customType: string, data: unknown) => entries.push(data) },
		navigationErrorRecorded: false,
		navigationErrorKind: null as "prepare_failed" | "vault_unavailable" | "timeout" | null,
		navigationErrorDetails: null,
		navigationFailureTracker: null,
		turnBinding: { vaultId: "vault-a", revision: 3 },
		bootstrap: null as { content: string } | null,
	};
	const nextTurn = (revision?: number) => {
		shared.navigationErrorRecorded = false;
		shared.navigationErrorKind = null;
		shared.navigationErrorDetails = null;
		if (revision !== undefined) shared.turnBinding = { vaultId: "vault-a", revision };
	};
	const enoent = (file: string) =>
		Object.assign(new Error(`ENOENT /secret/vault/${file}`), { code: "ENOENT" });
	recordNavigationFailure(shared, enoent("note.md"), "prepare");
	recordNavigationFailure(shared, enoent("note.md"), "prepare");
	nextTurn();
	recordNavigationFailure(shared, enoent("other.md"), "prepare");
	nextTurn(4);
	recordNavigationFailure(
		shared,
		Object.assign(new Error("EACCES /secret/vault/other.md"), { code: "EACCES" }),
		"routing",
	);
	expect(entries).toEqual([
		{
			v: 1,
			status: "error",
			errorKind: "prepare_failed",
			stage: "prepare",
			errorClass: "fs_error",
			consecutiveCount: 1,
		},
		{
			v: 1,
			status: "error",
			errorKind: "prepare_failed",
			stage: "prepare",
			errorClass: "fs_error",
			consecutiveCount: 2,
		},
		{
			v: 1,
			status: "error",
			errorKind: "prepare_failed",
			stage: "routing",
			errorClass: "permission_error",
			consecutiveCount: 1,
		},
	]);
	expect(JSON.stringify(entries)).not.toContain("/secret/vault");
	expect(shared.bootstrap?.content).toContain("Do not claim the Vault was read or searched.");
});
