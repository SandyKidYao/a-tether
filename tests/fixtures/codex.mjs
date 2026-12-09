#!/usr/bin/env node
// Offline stand-in for the Codex CLI. `login status` answers from $TEST_CODEX_LOGIN
// ("out" for logged out). `app-server` speaks JSON-RPC over stdio like Codex 0.162 with
// experimental raw events, and answers each turn by the last user text:
//   TOOLS a,b    calls the named tools in one reply, then answers with their results
//   UNKNOWN      calls a tool Codex was not given
//   DRIP n       streams n text deltas over n/10 seconds
//   HANG         never answers
//   FAIL kind    fails the turn with that codexErrorInfo
//   CODE         replies in code mode (a custom `exec` call)
//   CREDITS      reports a used-up plan with credits left, then replies
//   LIMITS json  reports that rate-limit snapshot, then replies
//   anything else gets "echo: <text>"
// A turn started without input continues after injected tool results. account/rateLimits/read
// answers $TEST_CODEX_LIMITS (JSON); without it the method is unknown, as in an older Codex.
// Everything it receives is appended to $TEST_LOG.
import {appendFileSync, existsSync, lstatSync, readdirSync, readlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {createInterface} from "node:readline";

const log = entry => process.env.TEST_LOG && appendFileSync(process.env.TEST_LOG, JSON.stringify({pid: process.pid, ...entry}) + "\n");
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "status") {
  if (process.env.TEST_CODEX_LOGIN === "out") { console.log("Not logged in"); process.exit(1); }
  console.log("Logged in using ChatGPT");
  process.exit(0);
}
if (args[0] !== "app-server") process.exit(2);

const home = process.env.CODEX_HOME;
const auth = join(home, "auth.json");
log({event: "start", args, cwd: process.cwd(), home, sqlite: process.env.CODEX_SQLITE_HOME, rustLog: process.env.RUST_LOG,
  files: readdirSync(home), authLink: existsSync(auth) && lstatSync(auth).isSymbolicLink() ? readlinkSync(auth) : undefined,
  keys: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"].filter(k => process.env[k] !== undefined)});

const send = message => console.log(JSON.stringify(message));
const notify = (method, params) => send({method, params});
let next = 1000;
const waiting = new Map();
// A request to the host, such as a tool call; resolves with the host's answer.
const ask = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); send({id, method, params}); });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let thread = "thr_" + process.pid, turn = "", seq = 0, responses = 0, history = [], tools = [];
const usage = n => ({totalTokens: 100 * n + 7, inputTokens: 100 * n, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 2});
const raw = item => notify("rawResponseItem/completed", {threadId: thread, turnId: turn, item});
const done = () => { responses++; notify("rawResponse/completed", {threadId: thread, turnId: turn, responseId: `resp_${process.pid}_${responses}`, usage: usage(responses)}); };
const complete = (status = "completed", error = null) => notify("turn/completed", {threadId: thread, turn: {id: turn, status, error, items: []}});
async function say(text, deltas = [text], pause = 0) {
  const id = "msg_" + process.pid + "_" + ++seq;
  for (const delta of deltas) {
    notify("item/agentMessage/delta", {threadId: thread, turnId: turn, itemId: id, delta});
    if (pause) await sleep(pause);
  }
  raw({type: "message", id, role: "assistant", content: [{type: "output_text", text}]});
  done();
  complete();
}

async function answer(input) {
  const text = input.filter(p => p.type === "text").map(p => p.text).join("\n");
  const last = history.at(-1);
  if (!input.length && last?.type === "function_call_output") return say("continued after " + last.call_id);
  if (text.startsWith("TOOLS ") || text === "UNKNOWN") {
    const names = text === "UNKNOWN" ? ["nope"] : text.slice(6).split(",");
    const rs = {type: "reasoning", id: "rs_" + process.pid, summary: [{type: "summary_text", text: "planning"}], encrypted_content: "ENC" + process.pid};
    notify("item/reasoning/summaryTextDelta", {threadId: thread, turnId: turn, itemId: rs.id, delta: "planning", summaryIndex: 0});
    raw(rs);
    const calls = names.map((name, i) => ({type: "function_call", id: "fc_" + i, call_id: `call_${process.pid}_${seq}_${i}`, name, arguments: JSON.stringify({n: i})}));
    for (const call of calls) raw(call);
    done();
    // Codex hands the calls over one at a time. A name it was not given it answers itself.
    const results = [];
    for (const call of calls) {
      if (!tools.includes(call.name)) { results.push("unsupported"); continue; }
      const result = await ask("item/tool/call", {threadId: thread, turnId: turn, callId: call.call_id, namespace: null, tool: call.name, arguments: {n: 0}});
      log({event: "result", callId: call.call_id, result});
      results.push(result.contentItems.map(c => c.type === "inputText" ? c.text : "[image]").join(" ") + (result.success ? "" : " (failed)"));
    }
    return say("got: " + results.join(" | "));
  }
  if (text.startsWith("DRIP ")) {
    const n = Number(text.slice(5));
    return say(Array.from({length: n}, (_, i) => "d" + i).join(""), Array.from({length: n}, (_, i) => "d" + i), 100);
  }
  if (text === "HANG") return;
  if (text.startsWith("FAIL ")) {
    const error = {message: "boom", codexErrorInfo: text.slice(5), additionalDetails: null};
    notify("error", {error, willRetry: false, threadId: thread, turnId: turn});
    return complete("failed", error);
  }
  if (text === "CODE") {
    raw({type: "custom_tool_call", id: "ctc", call_id: "call_code", name: "exec", input: "tools.read({})"});
    return done();
  }
  if (text.startsWith("LIMITS ")) {
    notify("account/rateLimits/updated", {rateLimits: JSON.parse(text.slice(7))});
    return say("limits");
  }
  if (text === "CREDITS") {
    notify("account/rateLimits/updated", {rateLimits: {limitId: "codex", primary: {usedPercent: 100}, secondary: null,
      credits: {hasCredits: true, unlimited: false, balance: "5"}}});
    return say("paid");
  }
  return say("echo: " + text, ["echo: ", text]);
}

for await (const line of createInterface({input: process.stdin})) {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === undefined) { waiting.get(message.id)?.(message.result); waiting.delete(message.id); continue; }
  const {id, method, params} = message;
  if (method === "initialize" && process.env.TEST_CODEX_INIT === "fail") send({id, error: {code: -32600, message: "unsupported capability"}});
  else if (method === "initialize") send({id, result: {userAgent: "fake"}});
  else if (method === "initialized") {}
  else if (method === "model/list") {
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({models: [
      {slug: "gpt-test-1", context_window: 300000, tool_mode: "code_mode_only"},
      {slug: "gpt-test-2", context_window: 200000, tool_mode: "code_mode_only"}]}));
    const efforts = list => list.map(reasoningEffort => ({reasoningEffort}));
    send({id, result: {nextCursor: null, data: [
      {id: "gpt-test-2", model: "gpt-test-2", displayName: "GPT Test 2", hidden: false, isDefault: false, inputModalities: ["text"],
        supportedReasoningEfforts: efforts(["low", "medium", "high"])},
      {id: "gpt-test-1", model: "gpt-test-1", displayName: "GPT Test 1", hidden: false, isDefault: true, inputModalities: ["text", "image"], defaultReasoningEffort: "medium",
        supportedReasoningEfforts: efforts(["low", "medium", "high", "xhigh", "max"])},
      {id: "gpt-hidden", model: "gpt-hidden", displayName: "Hidden", hidden: true, isDefault: false, inputModalities: ["text"], supportedReasoningEfforts: []}]}});
  } else if (method === "account/rateLimits/read" && process.env.TEST_CODEX_LIMITS) {
    log({event: "limits", params});
    send({id, result: JSON.parse(process.env.TEST_CODEX_LIMITS)});
  } else if (method === "thread/start") {
    tools = (params.dynamicTools ?? []).map(t => t.name);
    log({event: "thread", model: params.model, ephemeral: params.ephemeral, raw: params.experimentalRawEvents, tools, system: params.baseInstructions});
    send({id, result: {thread: {id: thread}}});
  } else if (method === "thread/inject_items") {
    history.push(...params.items);
    log({event: "inject", items: params.items});
    // Codex echoes injected items under a turn of its own.
    for (const item of params.items) notify("rawResponseItem/completed", {threadId: thread, turnId: "auto-compact-0", item});
    send({id, result: {}});
  } else if (method === "turn/start") {
    turn = "turn_" + process.pid + "_" + ++seq;
    log({event: "turn", input: params.input, effort: params.effort});
    send({id, result: {turn: {id: turn, status: "inProgress"}}});
    notify("turn/started", {threadId: thread, turn: {id: turn}});
    void answer(params.input);
  } else send({id, error: {code: -32601, message: "Method not found: " + method}});
}
