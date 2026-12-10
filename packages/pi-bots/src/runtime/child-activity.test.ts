import { afterEach, expect, it, vi } from "vitest";
import type { SubagentUpdateDetails } from "../types.js";
import { type ChildActivitySession, observeChildSessionActivity } from "./child-activity.js";
import { buildChildDispatchDetails } from "./child-session.js";

class FakeSession implements ChildActivitySession {
	readonly listeners = new Set<(event: unknown) => void>();

	subscribe(listener: (event: unknown) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	emit(event: unknown): void {
		for (const listener of this.listeners) listener(event);
	}
}

function details(runId: string): SubagentUpdateDetails {
	return {
		v: 1,
		runId,
		rootRunId: "root",
		from: "main",
		to: "review",
		depth: 1,
		round: 1,
		status: "running",
	};
}

function observe(session: FakeSession, runId: string, onUpdate = vi.fn()) {
	const stream = observeChildSessionActivity({ session, baseDetails: details(runId), onUpdate });
	return { stream, onUpdate };
}

afterEach(() => {
	vi.useRealTimers();
});

it("includes a bounded, sanitized handoff summary in the initial update", () => {
	const result = buildChildDispatchDetails(details("run-brief"), {
		task: "Inspect the results.",
		brief: {
			goal: "Check Bearer sample-value",
			scope: "qc",
			acceptance: "clean",
			verify: "tests",
			report: "summary",
		},
		reviewFiles: Array.from({ length: 14 }, (_, index) => `results/${index}.csv`),
	});
	expect(result).toMatchObject({
		runId: "run-brief",
		status: "running",
		stepCount: 0,
		currentAction: "Starting child session",
		task: "Inspect the results.",
		brief: { goal: "Check [redacted]" },
	});
	expect(result.reviewFiles).toHaveLength(12);
});

it("emits tool starts immediately", () => {
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-start");
	session.emit({
		type: "tool_execution_start",
		toolCallId: "call-1",
		toolName: "read",
		args: { path: "results/qc.csv" },
	});
	expect(onUpdate).toHaveBeenCalledTimes(1);
	expect(onUpdate.mock.lastCall?.[0]).toMatchObject({
		runId: "run-start",
		stepCount: 1,
		currentAction: "Read results/qc.csv",
		activity: { seq: 1, status: "running", toolCallId: "call-1" },
	});
	stream.unsubscribe();
});

it("coalesces tool updates and immediately reports completion duration", () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-10T00:00:00.000Z"));
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-update");
	session.emit({
		type: "tool_execution_start",
		toolCallId: "call-1",
		toolName: "read",
		args: { path: "results/qc.csv" },
	});
	vi.advanceTimersByTime(120);
	for (const partialResult of ["first chunk", "latest chunk"]) {
		session.emit({
			type: "tool_execution_update",
			toolCallId: "call-1",
			toolName: "read",
			args: { path: "results/qc.csv" },
			partialResult,
		});
	}
	expect(onUpdate).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(299);
	expect(onUpdate).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(1);
	expect(onUpdate).toHaveBeenCalledTimes(2);
	expect(onUpdate.mock.lastCall?.[0]).toMatchObject({
		activity: { seq: 3, status: "running", argsSummary: "Read results/qc.csv" },
		recentActivities: [{ seq: 3, status: "running" }],
	});
	vi.advanceTimersByTime(50);
	session.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", isError: false });
	expect(onUpdate).toHaveBeenCalledTimes(3);
	expect(onUpdate.mock.lastCall?.[0]).toMatchObject({
		stepCount: 1,
		activity: { seq: 4, status: "done", durationMs: 470 },
	});
	stream.unsubscribe();
});

it("marks failed tool executions as errors", () => {
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-error");
	session.emit({
		type: "tool_execution_start",
		toolCallId: "call-error",
		toolName: "bash",
		args: { command: "pytest" },
	});
	session.emit({
		type: "tool_execution_end",
		toolCallId: "call-error",
		toolName: "bash",
		isError: true,
		durationMs: 4,
	});
	expect(onUpdate.mock.lastCall?.[0].activity).toMatchObject({ status: "error", durationMs: 4 });
	stream.unsubscribe();
});

it("redacts sensitive keys and credential-like values and bounds summaries", () => {
	const bearer = ["Bearer", "sample-example-token"].join(" ");
	const credentialSuffix = String.fromCharCode(101, 120, 97, 109, 112, 108, 101, 49, 50, 51, 52);
	const apiKey = ["sk-", credentialSuffix].join("");
	const githubToken = ["gh", "p_", credentialSuffix].join("");
	const cookie = ["session=", "sample-example"].join("");
	const command = ["curl -H 'Authorization: ", bearer, "' https://example.test"].join("");
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-safe");
	session.emit({
		type: "tool_execution_start",
		toolCallId: "call-safe",
		toolName: "custom",
		args: { command, api_key: apiKey, github: githubToken, cookie, payload: "x".repeat(250) },
	});
	const summary = onUpdate.mock.lastCall?.[0].activity?.argsSummary ?? "";
	expect(summary).toContain("custom");
	expect(summary.length).toBeLessThanOrEqual(160);
	for (const secret of [bearer, apiKey, githubToken, cookie]) expect(summary).not.toContain(secret);
	expect(summary).not.toMatch(/api_key|cookie/i);
	stream.unsubscribe();
});

it("redacts credentials embedded in JSON strings and Basic Auth URLs", () => {
	const apiKey = ["sample", "api", "value"].join("");
	const basicPassword = ["sample", "basic", "pwd", "value"].join("-");
	const googleKey = ["AIza", "sampleGoogleKeyValue12345"].join("");
	const sensitiveKey = "private_key";
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-json-safe");
	session.emit({
		type: "tool_execution_start",
		toolCallId: "call-json-safe",
		toolName: "custom",
		args: {
			payload: JSON.stringify({
				nested: [{ apiKey, authorization: "Bearer sample-auth-value", [sensitiveKey]: "marker-value" }],
			}),
			url: `https://user:${basicPassword}@example.test/api`,
			google: googleKey,
			marker: { [sensitiveKey]: "marker-value" },
		},
	});
	const summary = onUpdate.mock.lastCall?.[0].activity?.argsSummary ?? "";
	for (const secret of [
		apiKey,
		basicPassword,
		"sample-auth-value",
		googleKey,
		sensitiveKey,
		"marker-value",
	]) {
		expect(summary).not.toContain(secret);
	}
	expect(summary.length).toBeLessThanOrEqual(160);
	stream.unsubscribe();
});

it("summarizes circular array arguments without throwing", () => {
	const circular: unknown[] = [];
	circular.push(circular);
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-circular");
	expect(() =>
		session.emit({
			type: "tool_execution_start",
			toolCallId: "call-circular",
			toolName: "custom",
			args: { nested: circular },
		}),
	).not.toThrow();
	expect(onUpdate.mock.lastCall?.[0].activity?.argsSummary?.length).toBeLessThanOrEqual(160);
	stream.unsubscribe();
});

it("handles nullish, BigInt, and oversized arguments", () => {
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-edge-values");
	expect(() =>
		session.emit({
			type: "tool_execution_start",
			toolCallId: "call-edge-values",
			toolName: "custom",
			args: { nullValue: null, missingValue: undefined, bigValue: 42n, longValue: "x".repeat(5000) },
		}),
	).not.toThrow();
	expect(onUpdate.mock.lastCall?.[0].activity?.argsSummary?.length).toBeLessThanOrEqual(160);
	stream.unsubscribe();
});

it("clears pending updates on tool end and observer disposal", () => {
	vi.useFakeTimers();
	const endedSession = new FakeSession();
	const ended = observe(endedSession, "run-ended-timer");
	endedSession.emit({ type: "tool_execution_start", toolCallId: "end", toolName: "bash", args: {} });
	endedSession.emit({ type: "tool_execution_update", toolCallId: "end", toolName: "bash", args: {} });
	endedSession.emit({ type: "tool_execution_end", toolCallId: "end", toolName: "bash" });
	const callsAfterEnd = ended.onUpdate.mock.calls.length;
	expect(ended.onUpdate.mock.lastCall?.[0].activity?.status).toBe("done");
	vi.advanceTimersByTime(300);
	expect(ended.onUpdate).toHaveBeenCalledTimes(callsAfterEnd);
	ended.stream.unsubscribe();

	const disposedSession = new FakeSession();
	const disposed = observe(disposedSession, "run-disposed-timer");
	disposedSession.emit({ type: "tool_execution_start", toolCallId: "dispose", toolName: "bash", args: {} });
	disposedSession.emit({ type: "tool_execution_update", toolCallId: "dispose", toolName: "bash", args: {} });
	const callsBeforeDispose = disposed.onUpdate.mock.calls.length;
	disposed.stream.unsubscribe();
	vi.advanceTimersByTime(300);
	expect(disposed.onUpdate).toHaveBeenCalledTimes(callsBeforeDispose);
	expect(disposedSession.listeners.size).toBe(0);
});

it("publishes visible assistant text without thinking blocks", () => {
	vi.useFakeTimers();
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-message");
	session.emit({
		type: "message_update",
		message: { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }] },
		assistantMessageEvent: { type: "thinking_delta", delta: "private reasoning" },
	});
	expect(onUpdate).not.toHaveBeenCalled();
	session.emit({
		type: "message_update",
		message: { role: "assistant", content: [] },
		assistantMessageEvent: { type: "text_delta", delta: "Checking the input file." },
	});
	vi.advanceTimersByTime(300);
	expect(onUpdate.mock.lastCall?.[0].activity).toMatchObject({
		kind: "message",
		status: "running",
		text: "Checking the input file.",
	});
	const credential = ["Bearer", "example-token"].join(" ");
	session.emit({
		type: "message_update",
		message: { role: "assistant", content: [] },
		assistantMessageEvent: { type: "text_delta", delta: ` Using ${credential}` },
	});
	vi.advanceTimersByTime(300);
	expect(onUpdate.mock.lastCall?.[0].activity?.text).not.toContain(credential);
	expect(onUpdate.mock.lastCall?.[0].activity?.text).not.toContain("example-token");
	expect(JSON.stringify(onUpdate.mock.calls)).not.toContain("private reasoning");
	stream.unsubscribe();
});

it("keeps each run attached to its own child session", () => {
	const sessionA = new FakeSession();
	const sessionB = new FakeSession();
	const a = observe(sessionA, "run-a");
	const b = observe(sessionB, "run-b");
	sessionA.emit({
		type: "tool_execution_start",
		toolCallId: "a",
		toolName: "bash",
		args: { command: "pwd" },
	});
	expect(a.onUpdate.mock.lastCall?.[0].runId).toBe("run-a");
	expect(b.onUpdate).not.toHaveBeenCalled();
	sessionB.emit({ type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: { command: "ls" } });
	expect(b.onUpdate.mock.lastCall?.[0].runId).toBe("run-b");
	a.stream.unsubscribe();
	b.stream.unsubscribe();
	expect(sessionA.listeners.size).toBe(0);
	expect(sessionB.listeners.size).toBe(0);
});

it("unsubscribes after observer errors", () => {
	const session = new FakeSession();
	const stream = observeChildSessionActivity({
		session,
		baseDetails: details("run-fail"),
		onUpdate: () => {
			throw new Error("update failed");
		},
	});
	try {
		expect(() =>
			session.emit({ type: "tool_execution_start", toolCallId: "x", toolName: "bash", args: {} }),
		).toThrow("update failed");
	} finally {
		stream.unsubscribe();
	}
	expect(session.listeners.size).toBe(0);
});

it("keeps only the latest twelve activities", () => {
	const session = new FakeSession();
	const { stream, onUpdate } = observe(session, "run-bounded");
	for (let step = 0; step < 15; step += 1) {
		session.emit({
			type: "tool_execution_start",
			toolCallId: `call-${step}`,
			toolName: "bash",
			args: { command: `command-${step}` },
		});
	}
	expect(onUpdate.mock.lastCall?.[0]).toMatchObject({ stepCount: 15 });
	expect(onUpdate.mock.lastCall?.[0].recentActivities).toHaveLength(12);
	expect(onUpdate.mock.lastCall?.[0].activity?.seq).toBe(15);
	stream.unsubscribe();
});
