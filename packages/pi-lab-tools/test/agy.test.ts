import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { agyConfig } from "../src/agy.provider.js";
import type { Profile } from "../src/agy-launch.js";
import { fakeAcpAgy, fakeLegacyAgy } from "./helpers/agy-fixtures.js";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
const fake = (version?: string, extra?: NodeJS.ProcessEnv, probe?: string) =>
	fakeLegacyAgy(roots, version, extra, probe);
const fakeAcp = (extra?: NodeJS.ProcessEnv, profile?: Profile) => fakeAcpAgy(roots, extra, profile);
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
it("streams deltas once and resumes only its own conversation", async () => {
	const config = await fake();
	const model = config.models[0];
	if (!model) throw Error();
	expect(model.id).toBe("hydrogen");
	const first = config.streamSimple(model, normalizeContext({ messages: [user("hello")] }), {
		sessionId: "one",
	});
	const events = [];
	for await (const e of first) events.push(e.type);
	expect(events).toContain("thinking_delta");
	const reply = await first.result();
	expect(reply.content).toHaveLength(2);
	const context = normalizeContext({ messages: [user("hello"), reply, user("next")] });
	expect(
		(await config.streamSimple(model, context, { sessionId: "one" }).result()).content.at(-1),
	).toMatchObject({ text: "resumed" });
	expect(
		(await config.streamSimple(model, context, { sessionId: "two" }).result()).content.at(-1),
	).toMatchObject({ text: "OK" });
});
it("streams agy 1.5 agent_response chunks without repeating the final result", async () => {
	const config = await fake();
	const model = config.models[0];
	if (!model) throw Error();
	const stream = config.streamSimple(model, normalizeContext({ messages: [user("nested")] }));
	const chunks = [];
	for await (const event of stream) if (event.type === "text_delta") chunks.push(event.delta);
	expect(chunks).toEqual(["O", "K"]);
});
it("returns a tool request without executing it", async () => {
	const config = await fake();
	const model = config.models[0];
	if (!model) throw Error();
	const answer = await config
		.streamSimple(
			model,
			normalizeContext({
				messages: [user("callbot")],
				tools: [{ name: "bot", description: "bot", parameters: { type: "object" } }],
			}),
		)
		.result();
	expect(answer.stopReason).toBe("toolUse");
	expect(answer.content.at(-1)).toMatchObject({ type: "toolCall", name: "bot", arguments: { id: "a" } });
});
it.each([
	["exhaust", "额度"],
	["authfail", "登录"],
])("sanitizes %s", async (input, expected) => {
	const config = await fake();
	const model = config.models[0];
	if (!model) throw Error();
	expect(
		(await config.streamSimple(model, normalizeContext({ messages: [user(input)] })).result()).errorMessage,
	).toContain(expected);
});
it("reports missing and old CLIs without usable models", async () => {
	expect((await fake("1.3.4")).name).toContain("升级");
	expect((await agyConfig({ AGY_BIN: "/missing", PATH: "" })).models).toEqual([]);
});

it("leaves host login state with Pi OAuth so logout cannot fall back to a static key", async () => {
	const config = await fake();
	const home = roots.at(-1);
	if (!home) throw Error();
	const isolated = await agyConfig(
		{ AGY_BIN: join(home, "agy"), PATH: process.env.PATH },
		{ home, geminiDir: home, appDataDir: home },
	);
	expect(config.apiKey).toBeDefined();
	expect(isolated.apiKey).toBeUndefined();
});

it("restricts the environment for version, catalog and inference and loads the no-tools agent", async () => {
	const config = await fake("1.5.30", {
		HOME: "/tmp",
		LANG: "C",
		LC_ALL: "C",
		LC_TEST: "yes",
		TMPDIR: tmpdir(),
		USER: "user",
		SHELL: "/bin/sh",
		LC_INSPECT: "deny",
		LC_preInspectPost: "deny",
		OPENAI_API_KEY: "deny",
		GEMINI_API_KEY: "deny",
		DRONE_PRIVATE: "deny",
		AGY_SECRET: "deny",
		NODE_OPTIONS: "",
		LC_API_KEY: "deny",
	});
	const model = config.models[0];
	expect(model?.id).toBe("hydrogen");
	if (!model) throw Error();
	const reply = await config.streamSimple(model, normalizeContext({ messages: [user("hello")] })).result();
	expect(reply.content.at(-1)).toMatchObject({ text: "OK" });
});

it("rejects a fake that advertises tools or writes the probe despite claiming no tools", async () => {
	const run = async (probe: string) => {
		await fake("1.5.30", {}, probe);
		const dir = roots.at(-1);
		if (!dir) throw Error();
		return promisify(execFile)(process.execPath, [
			"--experimental-strip-types",
			"scripts/verify-agy-tools.mjs",
			join(dir, "agy"),
		]);
	};
	await expect(run("clean")).resolves.toMatchObject({ stdout: expect.stringContaining("PASS") });
	await expect(run("advertise")).rejects.toMatchObject({ code: 1 });
	await expect(run("write")).rejects.toMatchObject({ code: 1 });
});

it("streams ACP thought/text deltas, maps usage, parses tools, and reuses the session process", async () => {
	const { config, readLog } = await fakeAcp();
	const model = config.models[0];
	expect(model?.input).toEqual(["text", "image"]);
	if (!model) throw Error();
	const s1 = config.streamSimple(model, normalizeContext({ messages: [user("hello first")] }), {
		sessionId: "s-acp",
	});
	const types: string[] = [];
	const thoughts: string[] = [];
	for await (const e of s1) {
		types.push(e.type);
		if (e.type === "thinking_delta") thoughts.push(e.delta);
	}
	expect(types).toEqual(expect.arrayContaining(["thinking_start", "thinking_end"]));
	expect(thoughts.join("")).toBe("step 1; step 2");
	const r1 = await s1.result();
	expect(r1.content).toMatchObject([
		{ type: "thinking", thinking: "step 1; step 2" },
		{ type: "text", text: "ACP_T1" },
	]);
	expect(r1.usage).toMatchObject({
		input: 100,
		output: 25,
		cacheRead: 10,
		cacheWrite: 5,
		reasoning: 12,
		totalTokens: 125,
	});
	const r2 = await config
		.streamSimple(model, normalizeContext({ messages: [user("hello first"), r1, user("second turn")] }), {
			sessionId: "s-acp",
		})
		.result();
	expect(r2.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T2" });
	const r3 = await config
		.streamSimple(
			model,
			normalizeContext({
				messages: [user("callbot")],
				tools: [{ name: "bot", description: "bot", parameters: { type: "object" } }],
			}),
		)
		.result();
	expect(r3.stopReason).toBe("toolUse");
	expect(r3.content.at(-1)).toMatchObject({ type: "toolCall", name: "bot", arguments: { id: "x" } });
	const log = await readLog();
	expect(log.filter((e) => e.event === "spawn")).toHaveLength(2);
	expect(log.find((e) => e.event === "set_model")).toMatchObject({ modelId: "gemini-4-neon-medium" });
	const prompts = log.filter((e) => e.event === "prompt");
	expect(String(prompts[1]?.text)).not.toContain("hello first");
	expect(String(prompts[1]?.text)).toContain("second turn");
});

it("passes native image blocks, denies permission requests, and enforces isolated env", async () => {
	const iso = await mkdtemp(join(tmpdir(), "iso-agy-"));
	roots.push(iso);
	const { config, readLog } = await fakeAcp(
		{ OPENAI_API_KEY: "secret", AGY_SECRET: "secret" },
		{ home: iso, geminiDir: join(iso, "gem"), appDataDir: join(iso, "app") },
	);
	const model = config.models[0];
	if (!model) throw Error();
	const imgMsg = {
		role: "user" as const,
		content: [
			{ type: "text" as const, text: "askperm inspect image" },
			{ type: "image" as const, data: "QUJD", mimeType: "image/png" },
		],
		timestamp: 1,
	};
	const reply = await config.streamSimple(model, normalizeContext({ messages: [imgMsg] })).result();
	expect(reply.content.at(-1)).toMatchObject({ type: "text", text: "SAW_IMAGE" });
	const log = await readLog();
	const spawnEvt = log.find((e) => e.event === "spawn") as {
		args: string[];
		env: Record<string, string | undefined>;
	};
	expect(spawnEvt.args).not.toContain("--app-data-dir");
	expect(spawnEvt.args).not.toContain("--gemini-dir");
	expect(spawnEvt.env).toMatchObject({
		HOME: iso,
		GEMINI_HOME: join(iso, "gem"),
		ANTIGRAVITY_APP_DATA_DIR: join(iso, "app"),
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
	});
	expect(spawnEvt.env.OPENAI_API_KEY).toBeUndefined();
	expect(spawnEvt.env.AGY_SECRET).toBeUndefined();
	expect(log.find((e) => e.event === "client_error")).toMatchObject({ id: 999 });
	const promptEvt = log.find((e) => e.event === "prompt");
	expect(promptEvt).toMatchObject({ hasImage: true });
	expect(String(promptEvt?.text)).not.toContain("QUJD");
});

it("handles ACP abort cancellation, error diagnostics, and process crash recovery", async () => {
	const { config, readLog } = await fakeAcp();
	const model = config.models[0];
	if (!model) throw Error();
	const tools = [{ name: "bot", description: "bot", parameters: { type: "object" } }];
	const ask = (prompt: string, opts?: Parameters<typeof config.streamSimple>[2]) =>
		config.streamSimple(model, normalizeContext({ messages: [user(prompt)], tools }), opts).result();
	const ac = new AbortController();
	const aborted = ask("hangcancel", { sessionId: "s-cancel", signal: ac.signal });
	setTimeout(() => ac.abort(), 120);
	expect(await aborted).toMatchObject({ stopReason: "aborted", errorMessage: "已取消" });
	expect((await ask("quota429")).errorMessage).toContain("额度");
	expect((await ask("auth401")).errorMessage).toContain("登录");
	expect((await ask("crashnow", { sessionId: "s-crash" })).stopReason).toBe("error");
	const after = await ask("after crash", { sessionId: "s-crash" });
	expect(after.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T1" });
	expect((await readLog()).some((e) => e.event === "cancel")).toBe(true);
	const multi = await ask("multitool");
	expect(multi.stopReason).toBe("toolUse");
	expect(multi.content.filter((c) => c.type === "toolCall")).toMatchObject([
		{ name: "bot", arguments: { id: "1" } },
		{ name: "bot", arguments: {} },
	]);
	const prose = await ask("prosetool");
	expect(prose.stopReason).toBe("toolUse");
	expect(prose.content.filter((c) => c.type === "text")).toMatchObject([{ text: "Checking.\n" }]);
	expect(prose.content.at(-1)).toMatchObject({ type: "toolCall", name: "bot", arguments: { id: "p" } });
	const fenced = await ask("fencetool");
	expect(fenced.stopReason).toBe("toolUse");
	expect(fenced.content.filter((c) => c.type === "text")).toEqual([]);
	expect(fenced.content.at(-1)).toMatchObject({ type: "toolCall", name: "bot", arguments: { id: "f" } });
	const mention = await ask("mentiontool");
	expect(mention.content.at(-1)).toMatchObject({ type: "text", text: "Explain <pi_tool> tag." });
	expect((await ask("badtool")).errorMessage).toContain("工具调用格式异常");
	expect((await ask("unclosedinvalid")).errorMessage).toContain("工具调用格式异常");
	expect((await ask("truncatedtool")).errorMessage).toContain("单次工具调用内容过长被截断");
	expect((await ask("emptyout")).errorMessage).toContain("未返回内容");
	for (const [k, name, args] of [
		["omittedclose", "bash", { command: "ls -la" }],
		["misspelledclose", "write", { path: "a.md", content: "ok" }],
		["latextool", "write", { content: String.raw`$\alpha+\mu\le\pm\_$` }],
		["rawnltool", "write", { content: "a\nb" }],
		["nestedclose", "write", { content: "x </pi_tool> y" }],
		["undeclaredtool", "mcp__biocontext__search", { q: "TP53" }],
	] as const) {
		expect((await ask(k)).content.at(-1)).toMatchObject({ type: "toolCall", name, arguments: args });
	}
	expect((await ask("stutterout")).content.at(-1)).toMatchObject({
		type: "text",
		text: "当前核心计算管线已完成。",
	});
});

it("deduplicates resumed ACP instructions/tools and resends tools when they change", async () => {
	const { config, readLog } = await fakeAcp();
	const model = config.models[0];
	if (!model) throw Error();
	const baseTools = [{ name: "bot", description: "bot", parameters: { type: "object" } }];
	const expandedTools = [
		...baseTools,
		{ name: "tool_search", description: "search", parameters: { type: "object" } },
	];
	const systemPrompt = "You are a lab assistant.";
	const r1 = await config
		.streamSimple(model, normalizeContext({ systemPrompt, tools: baseTools, messages: [user("step 1")] }), {
			sessionId: "s-dedup",
		})
		.result();
	const r2 = await config
		.streamSimple(
			model,
			normalizeContext({ systemPrompt, tools: baseTools, messages: [user("step 1"), r1, user("step 2")] }),
			{ sessionId: "s-dedup" },
		)
		.result();
	const r3 = await config
		.streamSimple(
			model,
			normalizeContext({
				systemPrompt,
				tools: expandedTools,
				messages: [user("step 1"), r1, user("step 2"), r2, user("step 3")],
			}),
			{ sessionId: "s-dedup" },
		)
		.result();
	expect(r3.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T3" });
	const log = await readLog();
	expect(log.filter((e) => e.event === "spawn")).toHaveLength(1);
	const payloads = log
		.filter((e) => e.event === "prompt")
		.map((e) => JSON.parse(String(e.text)) as Record<string, unknown>);
	expect(payloads[0]).toMatchObject({ instructions: systemPrompt, tools: baseTools });
	expect("instructions" in (payloads[1] ?? {})).toBe(false);
	expect("tools" in (payloads[1] ?? {})).toBe(false);
	expect("instructions" in (payloads[2] ?? {})).toBe(false);
	expect(payloads[2]?.tools).toEqual(expandedTools);
});

it("rotates ACP session before agy internal compaction on high token usage or Pi compaction", async () => {
	const { config, readLog } = await fakeAcp();
	const model = config.models[0];
	if (!model) throw Error();
	const tools = [{ name: "bot", description: "bot", parameters: { type: "object" } }];
	const systemPrompt = "Stay grounded.";

	// 1) High token usage (input + cacheRead >= 320_000) triggers proactive rotation on next turn
	const r1 = await config
		.streamSimple(model, normalizeContext({ systemPrompt, tools, messages: [user("highusage turn 1")] }), {
			sessionId: "s-rot-tokens",
		})
		.result();
	const r2 = await config
		.streamSimple(
			model,
			normalizeContext({ systemPrompt, tools, messages: [user("highusage turn 1"), r1, user("turn 2")] }),
			{ sessionId: "s-rot-tokens" },
		)
		.result();
	expect(r2.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T1" });

	// 2) Shortened messages.length (Pi compaction) triggers rotation instead of resuming
	const c1 = await config
		.streamSimple(model, normalizeContext({ systemPrompt, tools, messages: [user("m1")] }), {
			sessionId: "s-rot-compact",
		})
		.result();
	const c2 = await config
		.streamSimple(model, normalizeContext({ systemPrompt, tools, messages: [user("m1"), c1, user("m2")] }), {
			sessionId: "s-rot-compact",
		})
		.result();
	expect(c2.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T2" });
	const c3 = await config
		.streamSimple(model, normalizeContext({ systemPrompt, tools, messages: [c2, user("compacted")] }), {
			sessionId: "s-rot-compact",
		})
		.result();
	expect(c3.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T1" });

	const log = await readLog();
	expect(log.filter((e) => e.event === "spawn")).toHaveLength(4);
	const payloads = log
		.filter((e) => e.event === "prompt")
		.map((e) => JSON.parse(String(e.text)) as Record<string, unknown>);
	// After highusage rotation (payload index 1): full instructions + tools + messages sent
	expect(payloads[1]).toMatchObject({ instructions: systemPrompt, tools });
	expect(payloads[1]?.messages).toHaveLength(3);
	// After Pi compaction rotation (payload index 4): full instructions + tools + compacted messages sent
	expect(payloads[4]).toMatchObject({ instructions: systemPrompt, tools });
	expect(payloads[4]?.messages).toHaveLength(2);
});

it("auto-recovers once on malformed/truncated <pi_tool> and stops after one retry", async () => {
	const { config, readLog } = await fakeAcp();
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
