// Opt-in: invokes the real model account on C through this machine's ~/.a-tether/settings.json
// (token and client.url) and the port forward to C. `--model <id>` picks one of C's
// models, such as a GPT model on Codex; without it, C's recommended (first) model.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {spawn} from "node:child_process";
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {homedir, tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {header, protocol} from "../src/shared/protocol.ts";

const settings = await readFile(join(homedir(),".a-tether","settings.json"),"utf8").catch(() => "{}");
if (!JSON.parse(settings).token) throw new Error("Run `npx -y @a-tether/pi login <token>` on this machine first");
const dir = await realpath(await mkdtemp(join(tmpdir(),"a-tether-live-")));
// Pi runs with HOME pointed at dir, so copy the settings there.
await mkdir(join(dir,".a-tether"),{mode:0o700});
await writeFile(join(dir,".a-tether","settings.json"),settings,{mode:0o600});
const project = join(dir,"project-A");
const root = fileURLToPath(new URL("../",import.meta.url));
await mkdir(project);
async function run(tools, prompt) {
  const args = [join(root,"node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
    "--offline","--no-session","--no-extensions","--no-skills","--no-context-files","--no-mcp","--no-approve",
    "-e",join(root,"src/frontends/pi/extension.ts"),"--model","a-tether/"+model,"--mode","json","-p",
    ...(tools ? ["--tools",tools] : ["--no-tools"]),prompt];
  const child = spawn(process.execPath,args,{
    cwd:project,stdio:["ignore","pipe","inherit"],
    env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:join(dir,"pi")},
  });
  const done = once(child,"close");
  const results = [];
  let final;
  let streamed = "";
  // Assistant messages of the run: one request to C each.
  let requests = 0;
  for await (const line of createInterface({input:child.stdout})) {
    const event = JSON.parse(line);
    if (event.type === "tool_execution_end") results.push(event);
    if (event.type === "message_end" && event.message.role === "assistant") { final = event.message; requests++; }
    if (event.assistantMessageEvent?.type === "text_delta") streamed += event.assistantMessageEvent.delta;
  }
  assert.equal((await done)[0],0,final?.errorMessage);
  assert.equal(final?.stopReason,"stop",final?.errorMessage);
  return {results,streamed,requests,text:final.content.filter(b=>b.type==="text").map(b=>b.text).join("")};
}
// C reports how many model processes it started and how many requests an existing
// one served, which shows whether a conversation kept its process.
const config = JSON.parse(settings);
const url = config.client?.url ?? "http://127.0.0.1:" + (config.server?.port ?? 7310);
const headers = {authorization:"Bearer " + config.token, [header.protocol]:protocol};
const flag = process.argv.indexOf("--model");
const listed = await (await fetch(url+"/v1/models",{headers})).json();
if (!Array.isArray(listed) || !listed.length) throw new Error("C lists no models: " + JSON.stringify(listed));
const model = flag > 0 ? process.argv[flag + 1] : listed[0].id;
if (!listed.some(m => m.id === model)) throw new Error(`C has no model ${model}; it has ${listed.map(m => m.id).join(", ")}`);
console.log("Model: " + model);
async function sessions() {
  const health = await (await fetch(url+"/v1/health",{headers})).json();
  assert(health.sessions, "C runs a server older than 0.2.0");
  return health.sessions;
}
// One request straight to C, without Pi; returns the final assistant message.
async function ask(messages) {
  const id = crypto.randomUUID();
  const res = await fetch(url+"/v1/turns/"+id,{method:"POST",headers,body:JSON.stringify({model,context:{add:messages}})});
  for (const line of (await res.text()).split("\n").filter(Boolean)) {
    const frame = JSON.parse(line);
    if (frame.type === "error") throw new Error("C error: " + frame.code);
    if (frame.type === "done") return frame.event.message;
  }
  throw new Error("No final message");
}
try {
  const text = await run(null,"Reply with just these words: Tether stream ready.");
  assert(text.streamed.includes("Tether stream ready"));
  console.log("PASS Pi received text_delta");
  const marker = randomBytes(12).toString("hex");
  const expected = "VERIFIED-" + marker;
  await writeFile(join(project,"marker.txt"),marker+"\n");
  const before = await sessions();
  const turn = await run("read,edit,bash",
    "Use the named tools exactly once each, sequentially. Use read on marker.txt. Use edit to prefix its exact random line with VERIFIED-. Use bash to run pwd and cat marker.txt. Reply with only the resulting line.");
  assert.deepEqual(turn.results.map(e=>e.toolName),["read","edit","bash"]);
  assert(turn.results.every(e=>!e.isError));
  assert(JSON.stringify(turn.results[0].result).includes(marker));
  assert.equal((await readFile(join(project,"marker.txt"),"utf8")).trim(),expected);
  const bash = JSON.stringify(turn.results[2].result);
  assert(bash.includes(project) && bash.includes(expected));
  assert(turn.text.includes(expected));
  console.log("PASS A read -> edit -> bash; cwd, edited file and final answer match");
  const after = await sessions();
  const counts = `${turn.requests} requests, started +${after.started - before.started}, reused +${after.reused - before.reused}`;
  assert.equal(after.started - before.started, 1, "one model process for the whole tool loop: " + counts);
  // Every request after the first carries tool results to the process that waits for them.
  assert(after.reused - before.reused >= turn.requests - 1 && turn.requests >= 2, "each tool result went back to the waiting process: " + counts);
  console.log("PASS C served the tool loop from one model process (" + counts + ")");
  const first = [{role:"user",content:"Remember the word lantern. Reply with just: noted.",timestamp:Date.now()}];
  const reply = await ask(first);
  const start = await sessions();
  const second = await ask([...first,reply,{role:"user",content:"Which word did I ask you to remember? Reply with just the word.",timestamp:Date.now()}]);
  const end = await sessions();
  assert.deepEqual([end.started - start.started, end.reused - start.reused], [0, 1]);
  assert.match(second.content.filter(b=>b.type==="text").map(b=>b.text).join(""), /lantern/i);
  console.log("PASS a second user message continued the same model process");
} finally {
  await rm(dir,{recursive:true,force:true});
}
