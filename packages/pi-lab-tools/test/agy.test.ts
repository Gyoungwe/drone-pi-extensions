import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { agyConfig } from "../src/agy.provider.js";
import type { Profile } from "../src/agy-launch.js";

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

async function fakeAcp(extra: NodeJS.ProcessEnv = {}, profile?: Profile) {
	const dir = await mkdtemp(join(tmpdir(), "fake-agy-acp-"));
	roots.push(dir);
	const bin = join(dir, "agy");
	const logPath = join(dir, "acp-log.jsonl");
	await writeFile(
		bin,
		`#!/usr/bin/env node
const args=process.argv.slice(2);
const fs=require("node:fs");
const rl=require("node:readline");
const log=entry=>fs.appendFileSync(${JSON.stringify(logPath)},JSON.stringify(entry)+"\\n");
if(args[0]==="--version"){console.log("1.5.30");process.exit(0);}
if(args[0]==="models"){console.log("gemini-4-neon-medium\\tGemini 4 Neon (Medium)");process.exit(0);}
if(args[0]==="acp"&&args.includes("--help")){console.error("Start the Agent Client Protocol (ACP) stdio server\\n  --stdio");process.exit(0);}
if(args[0]!=="acp"||!args.includes("--stdio")||args.includes("--dangerously-skip-permissions"))process.exit(2);
const agent=args[args.indexOf("--agent")+1];
const header=fs.readFileSync(".agents/agents/"+agent+"/agent.md","utf8").split("---")[1].trim().split("\\n");
for(const f of ["tools: []","excludeDefaultComponents: true","inheritMcp: false"]) if(!header.includes(f))process.exit(5);
log({event:"spawn",pid:process.pid,args,env:{HOME:process.env.HOME,GEMINI_HOME:process.env.GEMINI_HOME,ANTIGRAVITY_APP_DATA_DIR:process.env.ANTIGRAVITY_APP_DATA_DIR,AGY_CLI_FORCE_FILE_TOKEN_STORAGE:process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,AGY_CLI_DISABLE_AUTO_UPDATE:process.env.AGY_CLI_DISABLE_AUTO_UPDATE,OPENAI_API_KEY:process.env.OPENAI_API_KEY,AGY_SECRET:process.env.AGY_SECRET}});
const send=m=>process.stdout.write(JSON.stringify(m)+"\\n");
const st={sid:"acp-"+process.pid,turn:0,pendingCancel:null,pendingPerm:null};
rl.createInterface({input:process.stdin}).on("line",line=>{
 if(!line.trim())return;
 const msg=JSON.parse(line);
 if(msg.error){
  log({event:"client_error",id:msg.id,error:msg.error});
  if(st.pendingPerm){const fn=st.pendingPerm;st.pendingPerm=null;fn();}
  return;
 }
 if(msg.method==="initialize"){
  send({jsonrpc:"2.0",id:msg.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true}}}});
 }else if(msg.method==="session/new"){
  send({jsonrpc:"2.0",id:msg.id,result:{sessionId:st.sid,models:{currentModelId:"gemini-4-neon-high"}}});
 }else if(msg.method==="session/set_model"){
  log({event:"set_model",modelId:msg.params.modelId});
  send({jsonrpc:"2.0",id:msg.id,result:{}});
 }else if(msg.method==="session/cancel"){
  log({event:"cancel",sessionId:msg.params.sessionId});
  if(st.pendingCancel){send({jsonrpc:"2.0",id:st.pendingCancel,error:{code:-32800,message:"cancelled"}});st.pendingCancel=null;}
 }else if(msg.method==="session/prompt"){
  st.turn++;
  const prompt=msg.params.prompt||[];
  const text=prompt.find(p=>p.type==="text")?.text||"";
  log({event:"prompt",turn:st.turn,parts:prompt.map(p=>p.type),hasImage:prompt.some(p=>p.type==="image"),textLen:text.length,text});
  if(text.includes("quota429")){send({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"429 resource_exhausted"}});return;}
  if(text.includes("auth401")){send({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"401 unauthenticated"}});return;}
  if(text.includes("crashnow")){process.exit(1);}
  if(text.includes("hangcancel")){st.pendingCancel=msg.id;return;}
  const finish=()=>{
   send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"step 1; "}}}});
   send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"step 2"}}}});
   const out=text.includes("callbot")?'<pi_tool>{"name":"bot","arguments":{"id":"x"}}</pi_tool>':prompt.some(p=>p.type==="image")?"SAW_IMAGE":"ACP_T"+st.turn;
   send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:out.slice(0,4)}}}});
   send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:out.slice(4)}}}});
   send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn",usage:{inputTokens:100,outputTokens:25,cachedReadTokens:10,cachedWriteTokens:5,thoughtTokens:12,totalTokens:125}}});
  };
  if(text.includes("askperm")){st.pendingPerm=finish;send({jsonrpc:"2.0",id:999,method:"session/request_permission",params:{tool:"bash"}});return;}
  finish();
 }
});`,
		{ mode: 0o700 },
	);
	const config = await agyConfig({ AGY_BIN: bin, PATH: process.env.PATH, ...extra }, profile);
	const readLog = async () =>
		(await readFile(logPath, "utf8"))
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	return { config, readLog, dir };
}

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
	expect(types).toContain("thinking_start");
	expect(types).toContain("thinking_end");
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
	// Second turn reuses the same ACP subprocess and sends only incremental user message.
	const r2 = await config
		.streamSimple(model, normalizeContext({ messages: [user("hello first"), r1, user("second turn")] }), {
			sessionId: "s-acp",
		})
		.result();
	expect(r2.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T2" });
	// Third turn with <pi_tool> parses tool call without leaking marker text.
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
	const spawns = log.filter((e) => e.event === "spawn");
	expect(spawns).toHaveLength(2); // 1 pooled for s-acp (turns 1+2), 1 unkeyed for turn 3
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
	const reply = await config
		.streamSimple(
			model,
			normalizeContext({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "askperm inspect image" },
							{ type: "image", data: "QUJD", mimeType: "image/png" },
						],
						timestamp: 1,
					},
				],
			}),
		)
		.result();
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
	const ac = new AbortController();
	const abortedStream = config.streamSimple(model, normalizeContext({ messages: [user("hangcancel")] }), {
		sessionId: "s-cancel",
		signal: ac.signal,
	});
	setTimeout(() => ac.abort(), 120);
	const aborted = await abortedStream.result();
	expect(aborted.stopReason).toBe("aborted");
	expect(aborted.errorMessage).toBe("已取消");
	const quota = await config.streamSimple(model, normalizeContext({ messages: [user("quota429")] })).result();
	expect(quota.errorMessage).toContain("额度");
	const auth = await config.streamSimple(model, normalizeContext({ messages: [user("auth401")] })).result();
	expect(auth.errorMessage).toContain("登录");
	const crashed = await config
		.streamSimple(model, normalizeContext({ messages: [user("crashnow")] }), { sessionId: "s-crash" })
		.result();
	expect(crashed.stopReason).toBe("error");
	const recovered = await config
		.streamSimple(model, normalizeContext({ messages: [user("after crash")] }), { sessionId: "s-crash" })
		.result();
	expect(recovered.content.at(-1)).toMatchObject({ type: "text", text: "ACP_T1" });
	expect((await readLog()).some((e) => e.event === "cancel")).toBe(true);
});
