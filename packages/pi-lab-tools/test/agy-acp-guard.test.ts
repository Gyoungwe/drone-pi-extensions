import { rm } from "node:fs/promises";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { fakeAcpAgy } from "./helpers/agy-fixtures.js";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

it("does not rotate on cumulative cacheRead, handles stopReason cancelled/max_tokens, and isolates late chunks", async () => {
	const { config, readLog } = await fakeAcpAgy(roots);
	const model = config.models[0];
	if (!model) throw Error();
	const tools = [{ name: "bot", description: "bot", parameters: { type: "object" } }];

	// 1) Cumulative cacheRead (2.95M) with 150K active input must NOT trigger 320K rotation
	const m1 = await config
		.streamSimple(model, normalizeContext({ tools, messages: [user("cumulativecache turn 1")] }), {
			sessionId: "s-cum-cache",
		})
		.result();
	const m2 = await config
		.streamSimple(
			model,
			normalizeContext({ tools, messages: [user("cumulativecache turn 1"), m1, user("turn 2")] }),
			{ sessionId: "s-cum-cache" },
		)
		.result();
	expect(m2.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T2" });

	// 2) stopReason="cancelled" terminates immediately with 0 retries
	const cancelled = await config
		.streamSimple(model, normalizeContext({ tools, messages: [user("stopcancelled")] }), {
			sessionId: "s-stop-cancel",
		})
		.result();
	expect(cancelled).toMatchObject({ stopReason: "aborted", errorMessage: "已取消" });

	// 3) stopReason="max_tokens" with empty text surfaces truncation diagnostic
	const maxed = await config
		.streamSimple(model, normalizeContext({ tools, messages: [user("maxtokenempty")] }), {
			sessionId: "s-stop-max",
		})
		.result();
	expect(maxed.stopReason).toBe("error");
	expect(maxed.errorMessage).toContain("过长被截断");

	// 4) Late chunk emitted after cancel is never delivered to aborted turn or next turn
	const ac = new AbortController();
	const abortedP = config
		.streamSimple(model, normalizeContext({ tools, messages: [user("hangcancel")] }), {
			sessionId: "s-late-chunk",
			signal: ac.signal,
		})
		.result();
	setTimeout(() => ac.abort(), 60);
	const abortedRes = await abortedP;
	expect(abortedRes.stopReason).toBe("aborted");
	expect(JSON.stringify(abortedRes.content)).not.toContain("LATE_STALE_CHUNK");

	const log = await readLog();
	const cumPrompts = log.filter((e) => e.event === "prompt" && String(e.text).includes("cumulativecache"));
	expect(cumPrompts).toHaveLength(1);
});

it("auto-recovers once on malformed/truncated <pi_tool> and stops after one retry", async () => {
	const { config, readLog } = await fakeAcpAgy(roots);
	const model = config.models[0];
	if (!model) throw Error();
	const ask = (p: string) => config.streamSimple(model, normalizeContext({ messages: [user(p)] })).result();
	const ok = await ask("recovertool");
	expect([ok.stopReason, ok.errorMessage]).toEqual(["toolUse", undefined]);
	const expectedCall = { type: "toolCall", name: "write", arguments: { path: "a.py", content: "ok" } };
	expect(ok.content.at(-1)).toMatchObject(expectedCall);
	const bad = await ask("alwaysbadtool");
	expect(bad.stopReason).toBe("error");
	expect(bad.errorMessage).toContain("工具调用格式异常");
	expect((await readLog()).filter((e) => e.event === "prompt")).toHaveLength(4);
});
