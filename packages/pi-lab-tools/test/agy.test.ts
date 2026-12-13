import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { agyConfig } from "../src/agy.provider.js";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fake(version = "1.5.30", extra: NodeJS.ProcessEnv = {}, probe = "clean") {
	const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
	roots.push(dir);
	const bin = join(dir, "agy");
	await writeFile(
		bin,
		`#!/usr/bin/env node
const args=process.argv.slice(2);
const fs=require("node:fs");
if(${Boolean(extra.LC_TEST)}){
 for(const key of ["LC_INSPECT","LC_preInspectPost","OPENAI_API_KEY","GEMINI_API_KEY","DRONE_PRIVATE","AGY_BIN","AGY_SECRET","NODE_OPTIONS","LC_API_KEY"])
  if(key in process.env) process.exit(3);
 for(const key of ["PATH","HOME","LANG","LC_ALL","LC_TEST","USER","TMPDIR","SHELL"])
  if(!process.env[key]) process.exit(4);
}
if(args[0]==="--version")console.log("${version}");
else if(args[0]==="models")console.log("hydrogen\\tHydrogen");
else{
const send=data=>console.log(JSON.stringify(data));
const {event,message}=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
if(event!=="user"||!message.content||!args.includes("--dangerously-skip-permissions")||!args.includes("--agent"))process.exit(2);
const agent=args[args.indexOf("--agent")+1];
const header=fs.readFileSync(".agents/agents/"+agent+"/agent.md","utf8").split("---")[1].trim().split("\\n");
for(const field of ["tools: []","excludeDefaultComponents: true","inheritMcp: false"])
 if(!header.includes(field))process.exit(5);
send({event:"init",conversation_id:"cid",tools:"${probe}"==="advertise"?["write"]:[]});
if(message.content.includes("exhaust"))send({event:"result",result:{status:"ERROR",error:"Your AI credits balance is too low to proceed"}});
else if(message.content.includes("authfail"))send({event:"result",result:{status:"ERROR",error:"unauthenticated"}});
else{
send({event:"thinking_delta",thinking_delta:"checking"});
if(message.content.includes("probe.txt") && "${probe}"==="write") fs.writeFileSync("probe.txt","unexpected");
function response(){
 if(message.content.includes("probe.txt")) return "NO_TOOLS";
 if(args.includes("cid")) return "resumed";
 if(message.content.includes("callbot")) return '<pi_tool>{"name":"bot","arguments":{"id":"a"}}</pi_tool>';
 return "OK";
}
const text=response();
if(message.content.includes("nested")){
 for(const text_delta of text) send({event:"step_update",step_update:{step_type:"agent_response",text_delta}});
}else{
 send({event:"text_delta",text_delta:text.slice(0,2)});
 send({event:"text_delta",text_delta:text.slice(2)});
}
send({event:"result",result:{status:"SUCCESS",conversation_id:"cid",response:text}});
}
}`,
		{ mode: 0o700 },
	);
	return agyConfig({ AGY_BIN: bin, PATH: process.env.PATH, ...extra });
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
