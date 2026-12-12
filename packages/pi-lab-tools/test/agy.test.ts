import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { agyConfig } from "../src/agy.provider.js";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fake(version = "1.5.30") {
	const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
	roots.push(dir);
	const bin = join(dir, "agy");
	await writeFile(
		bin,
		`#!/usr/bin/env node
const args=process.argv.slice(2);
if(args[0]==="--version")console.log("${version}");
else if(args[0]==="models")console.log("hydrogen\\tHydrogen");
else{
const send=data=>console.log(JSON.stringify(data));
const {event,message}=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
if(event!=="user"||!message.content||!args.includes("--dangerously-skip-permissions")||!args.includes("--agent"))process.exit(2);
send({event:"init",conversation_id:"cid"});
if(message.content.includes("exhaust"))send({event:"result",result:{status:"ERROR",error:"Your AI credits balance is too low to proceed"}});
else if(message.content.includes("authfail"))send({event:"result",result:{status:"ERROR",error:"unauthenticated"}});
else{
send({event:"thinking_delta",thinking_delta:"checking"});
const text=args.includes("cid")?"resumed":message.content.includes("callbot")?'<pi_tool>{"name":"bot","arguments":{"id":"a"}}</pi_tool>':"OK";
send({event:"text_delta",text_delta:text.slice(0,2)});
send({event:"text_delta",text_delta:text.slice(2)});
send({event:"result",result:{status:"SUCCESS",conversation_id:"cid",response:text}});
}
}`,
		{ mode: 0o700 },
	);
	return agyConfig({ AGY_BIN: bin, PATH: process.env.PATH });
}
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
