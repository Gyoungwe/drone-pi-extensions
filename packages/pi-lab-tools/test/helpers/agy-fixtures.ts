import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyConfig } from "../../src/agy.provider.js";
import type { Profile } from "../../src/agy-launch.js";

export async function fakeLegacyAgy(
	roots: string[],
	version = "1.5.30",
	extra: NodeJS.ProcessEnv = {},
	probe = "clean",
) {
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

export async function fakeAcpAgy(roots: string[], extra: NodeJS.ProcessEnv = {}, profile?: Profile) {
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
const st={sid:"acp-"+process.pid,turn:0,pendingCancel:null,pendingPerm:null,lastBad:null};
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
  if(text.includes("hangcancel")){
   st.pendingCancel=msg.id;
   setTimeout(()=>send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,requestId:msg.id,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"LATE_STALE_CHUNK"}}}}),180);
   return;
  }
  if(text.includes("stopcancelled")){
   send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"cancelled",usage:{inputTokens:10,outputTokens:0,totalTokens:10}}});
   return;
  }
  if(text.includes("maxtokenempty")){
   st.lastBad="truncatedtool";
   send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"max_tokens",usage:{inputTokens:10,outputTokens:0,totalTokens:10}}});
   return;
  }
  const finish=()=>{
   send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"step 1; "}}}});
   send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"step 2"}}}});
   const isRecovery=text.includes("Your previous <pi_tool> JSON call was malformed");
   const out=isRecovery?(st.lastBad==="recovertool"?'<pi_tool>{"name":"write","arguments":{"path":"a.py","content":"ok"}}</pi_tool>':st.lastBad==="truncatedtool"?'<pi_tool>{"name":"write","arguments":{"path":"plan.md","content":"cut...':st.lastBad==="unclosedinvalid"?'<pi_tool>{"arguments":"bad"}':'<pi_tool>{broken}</pi_tool>'):text.includes("recovertool")?(st.lastBad="recovertool",'<pi_tool>{"name":"write","arguments":{"content":"unterminated...'):text.includes("alwaysbadtool")?(st.lastBad="alwaysbadtool",'<pi_tool>{broken}</pi_tool>'):text.includes("stutterout")?"×</pi_tool> Wait: oops, don't put ×! </pi_tool> ... emit ONLY \`\`! 当前核心计算管线已完成。":text.includes("multitool")?'<pi_tool>{"name":"bot","arguments":{"id":"1"}}</pi_tool>\\n<pi_tool>{"name":"bot"}</pi_tool>':text.includes("omittedclose")?'<pi_tool>{"name":"bash","arguments":{"command":"ls -la"}}':text.includes("misspelledclose")?'<pi_tool>{"name":"write","arguments":{"path":"a.md","content":"ok"}}</tool>':text.includes("unclosedinvalid")?(st.lastBad="unclosedinvalid",'<pi_tool>{"arguments":"bad"}'):text.includes("prosetool")?'Checking.\\n<pi_tool>{"name":"bot","arguments":{"id":"p"}}</pi_tool>':text.includes("fencetool")?'\`\`\`xml\\n<pi_tool>{"name":"bot","arguments":{"id":"f"}}</pi_tool>\\n\`\`\`':text.includes("latextool")?'<pi_tool>{"name":"write","arguments":{"content":"$\\\\alpha+\\\\mu\\\\le\\\\pm\\\\_$"}}</pi_tool>':text.includes("rawnltool")?'<pi_tool>{"name":"write","arguments":{"content":"a\\nb"}}</pi_tool>':text.includes("nestedclose")?'<pi_tool>{"name":"write","arguments":{"content":"x </pi_tool> y"}}</pi_tool>':text.includes("undeclaredtool")?'<pi_tool>{"name":"mcp__biocontext__search","arguments":{"q":"TP53"}}</pi_tool>':text.includes("truncatedtool")?(st.lastBad="truncatedtool",'<pi_tool>{"name":"write","arguments":{"path":"plan.md","content":"cut...'):text.includes("badtool")?(st.lastBad="badtool",'<pi_tool>{broken}</pi_tool>'):text.includes("emptyout")?"":text.includes("mentiontool")?"Explain <pi_tool> tag.":text.includes("callbot")?'<pi_tool>{"name":"bot","arguments":{"id":"x"}}</pi_tool>':prompt.some(p=>p.type==="image")?"SAW_IMAGE":"ACP_T"+st.turn;
   if(out){
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:out.slice(0,4)}}}});
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:st.sid,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:out.slice(4)}}}});
   }
   const usage=text.includes("cumulativecache")?{inputTokens:150000,outputTokens:21905,cachedReadTokens:2952698,cachedWriteTokens:0,thoughtTokens:12,totalTokens:171905}:text.includes("highusage")?{inputTokens:330000,outputTokens:25,cachedReadTokens:10000,cachedWriteTokens:5,thoughtTokens:12,totalTokens:330025}:{inputTokens:100,outputTokens:25,cachedReadTokens:10,cachedWriteTokens:5,thoughtTokens:12,totalTokens:125};
   send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn",usage}});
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
