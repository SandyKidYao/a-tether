// The Codex backend (docs/dev/codex-backend.md), driven through the offline fixture
// tests/fixtures/codex.mjs, which stands in for `codex login status` and `codex app-server`.
import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {normalizeContext, type AssistantMessage, type Message, type SimpleStreamOptions, type Tool} from "@earendil-works/pi-ai";
import type {BackendModel} from "../src/backends/backend.ts";
import {codex, codexCode} from "../src/backends/codex/index.ts";
import {codexPool} from "../src/backends/codex/live.ts";
import {CodexProcess, getCodexStatus} from "../src/backends/codex/process.ts";
import {codexEffort} from "../src/backends/codex/turn.ts";
import {setIdleTimeout} from "../src/backends/pool.ts";
import {api, providerId} from "../src/shared/protocol.ts";
import {useHome, writeSettings} from "./helpers.ts";

export const codexFixture = fileURLToPath(new URL("./fixtures/codex.mjs", import.meta.url));
const read: Tool = {name: "read", description: "Read a file", parameters: {type: "object"} as Tool["parameters"]};
const bash: Tool = {name: "bash", description: "Run a command", parameters: {type: "object"} as Tool["parameters"]};
const user = (content: string): Message => ({role: "user", content, timestamp: 0});
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// The variables the backend reads from C's environment, set for one test.
function useEnv(t: TestContext, values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  t.after(() => { for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

export async function setupCodex(t: TestContext, server: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tether-codex-"));
  const log = join(dir, "log.jsonl");
  const userHome = join(dir, ".codex");
  await mkdir(userHome);
  await writeFile(join(userHome, "auth.json"), "{}");
  useHome(t, dir);
  useEnv(t, {TEST_LOG: log, CODEX_HOME: userHome, TEST_CODEX_LOGIN: undefined, OPENAI_API_KEY: "sk-should-not-reach-codex"});
  await writeSettings(dir, {server: {codex: codexFixture, ...server}});
  t.after(async () => {
    await codex.close?.();
    setIdleTimeout(60 * 60_000);
    await rm(dir, {recursive: true, force: true});
  });
  const entries = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  const models = await codex.models(AbortSignal.timeout(20_000));
  return {dir, userHome, models, entries, of: async (event: string) => (await entries()).filter(e => e.event === event)};
}

async function turn(model: BackendModel, tools: Tool[], messages: Message[], options: SimpleStreamOptions = {}) {
  const stream = codex.stream(model, normalizeContext({systemPrompt: "Be brief.", tools, messages}), options);
  for await (const _ of stream);
  return stream.result();
}
const texts = (m: AssistantMessage) => m.content.flatMap(b => b.type === "text" ? [b.text] : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await predicate()) return; await delay(20); }
  assert.fail("Timed out waiting for condition");
}

test("discovery lists Codex's visible models, default first, from a catalog switched to direct tools", async t => {
  const {models, of} = await setupCodex(t);
  assert.deepEqual(models.map(m => m.id), ["gpt-test-1", "gpt-test-2"], "hidden models are left out");
  const [first, second] = models;
  assert.deepEqual([first.backend, first.name, first.contextWindow, first.input, first.reasoning], ["Codex", "GPT Test 1", 300000, ["text", "image"], true]);
  assert.deepEqual(second.input, ["text"]);
  const [start] = await of("start");
  assert.ok(!start.args.some((a: string) => a.startsWith("model_catalog_json")), "discovery downloads the catalog itself");
});

test("each Codex process gets an empty home that links the user's credentials and nothing else", async t => {
  const {models, userHome, of} = await setupCodex(t);
  const m = await turn(models[0], [read], [user("hello")]);
  assert.equal(m.stopReason, "stop", m.errorMessage);
  // One for discovery, one reading the usage limits in the background, one for the turn.
  await until(async () => (await of("start")).length === 3);
  const starts = await of("start");
  for (const start of starts) {
    assert.deepEqual(start.files, ["auth.json"], "no config.toml, AGENTS.md, skills or hooks");
    assert.equal(start.authLink, join(userHome, "auth.json"));
    assert.equal(start.sqlite, start.home, "Codex's databases stay in the private home");
    assert.equal(start.rustLog, "error");
    assert.deepEqual(start.keys, [], "API keys in C's environment do not reach Codex");
    for (const feature of ["shell_tool", "unified_exec", "hooks", "plugins", "code_mode_host", "multi_agent"]) {
      assert.ok(start.args.join(" ").includes("--disable " + feature), feature);
    }
    assert.ok(start.args.includes("web_search=\"disabled\""));
    assert.ok(start.args.includes("project_doc_max_bytes=0"));
  }
  const catalog = starts[1].args.find((a: string) => a.startsWith("model_catalog_json="));
  assert.ok(catalog, "turn processes start from the prepared catalog");
  const rows = JSON.parse(await readFile(JSON.parse(catalog.slice("model_catalog_json=".length)), "utf8")).models;
  assert.deepEqual(rows.map((r: any) => r.tool_mode), ["direct", "direct"]);
  const [thread] = await of("thread");
  assert.deepEqual([thread.model, thread.ephemeral, thread.raw, thread.tools], ["gpt-test-1", true, true, ["read"]]);
  assert.match(thread.system, /^Be brief\.[\s\S]*Pi runs on computer A/);
  await codex.close?.();
  for (const start of starts) await until(() => !existsSync(start.home));
});

test("one process carries a GPT conversation through parallel tool calls and later messages", async t => {
  const {models, of} = await setupCodex(t);
  const model = models[0];
  const history: Message[] = [user("TOOLS read,bash")];
  const m1 = await turn(model, [read, bash], history);
  assert.equal(m1.stopReason, "toolUse", m1.errorMessage);
  const calls = m1.content.filter(b => b.type === "toolCall");
  assert.deepEqual(calls.map(c => c.type === "toolCall" && [c.name, c.arguments]), [["read", {n: 0}], ["bash", {n: 1}]]);
  const thinking = m1.content.find(b => b.type === "thinking");
  assert.equal(thinking?.type === "thinking" && thinking.thinking, "planning");
  assert.match(thinking?.type === "thinking" ? thinking.thinkingSignature ?? "" : "", /"encrypted_content":"ENC/);
  // Per call: input less the cached part.
  assert.deepEqual([m1.usage.input, m1.usage.cacheRead, m1.usage.output], [60, 40, 7]);
  assert.equal(codexPool().length, 1);
  assert.equal(codexPool()[0].state, "awaitingTools");

  const [c1, c2] = calls.map(c => c.type === "toolCall" ? c.id : "");
  history.push(m1,
    {role: "toolResult", toolCallId: c1, toolName: "read", content: [{type: "text", text: "file"}, {type: "image", data: PNG, mimeType: "image/png"}], isError: false, timestamp: 0},
    {role: "toolResult", toolCallId: c2, toolName: "bash", content: [{type: "text", text: "nope"}], isError: true, timestamp: 0});
  const m2 = await turn(model, [read, bash], history);
  assert.equal(m2.stopReason, "stop", m2.errorMessage);
  assert.deepEqual(texts(m2), ["got: file [image] | nope (failed)"]);
  const results = await of("result");
  assert.deepEqual(results[0].result.contentItems[1], {type: "inputImage", imageUrl: "data:image/png;base64," + PNG});

  history.push(m2, user("hello"));
  await until(() => codexPool()[0]?.state === "idle");
  const m3 = await turn(model, [read, bash], history);
  assert.deepEqual(texts(m3), ["echo: hello"]);
  assert.equal((await of("thread")).length, 1, "the whole conversation used one process");
  assert.equal((await of("inject")).length, 0);
});

test("a rebuilt process gets the history as native items and continues after tool results", async t => {
  const {models, of} = await setupCodex(t);
  const model = models[0];
  const earlier: AssistantMessage = {role: "assistant", api, provider: providerId, model: "claude-test-1", stopReason: "toolUse", timestamp: 0,
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    content: [{type: "thinking", thinking: "x", thinkingSignature: JSON.stringify({type: "reasoning", encrypted_content: "OTHER"})},
      {type: "text", text: "let me look"}, {type: "toolCall", id: "toolu_1", name: "read", arguments: {path: "a"}}]};
  const m = await turn(model, [read], [
    {role: "user", content: [{type: "text", text: "look"}, {type: "image", data: PNG, mimeType: "image/png"}], timestamp: 0},
    earlier, {role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{type: "text", text: "out"}], isError: false, timestamp: 0}]);
  assert.deepEqual(texts(m), ["continued after toolu_1"], m.errorMessage);
  const [inject] = await of("inject");
  assert.deepEqual(inject.items, [
    {type: "message", role: "user", content: [{type: "input_text", text: "look"}, {type: "input_image", image_url: "data:image/png;base64," + PNG}]},
    {type: "message", role: "assistant", content: [{type: "output_text", text: "let me look"}]},
    {type: "function_call", call_id: "toolu_1", name: "read", arguments: "{\"path\":\"a\"}"},
    {type: "function_call_output", call_id: "toolu_1", output: "out"},
  ], "reasoning from another model is left out");
  const [start] = await of("turn");
  assert.deepEqual(start.input, [], "nothing new to say: the model continues");

  const m2 = await turn(model, [read], [user("a"), {...earlier, model: model.id, content: [{type: "text", text: "b"}], stopReason: "stop"}, user("c")]);
  assert.deepEqual(texts(m2), ["echo: c"]);
  const injects = await of("inject");
  assert.equal(injects.length, 2);
  assert.deepEqual(injects[1].items.map((i: any) => i.role), ["user", "assistant"]);
});

test("other tools or a rebuilt history start a new process; reasoning levels map onto Codex's", async t => {
  const {models, of} = await setupCodex(t);
  const model = models[0];
  const history: Message[] = [user("hello")];
  const m1 = await turn(model, [read], history, {reasoning: "minimal"});
  history.push(m1, user("again"));
  await until(() => codexPool()[0]?.state === "idle");
  const m2 = await turn(model, [read, bash], history, {reasoning: "max"});
  assert.deepEqual(texts(m2), ["echo: again"], m2.errorMessage);
  assert.equal((await of("thread")).length, 2, "Codex takes its tools only when a thread starts");
  // Codex keeps a turn's level for later turns: none asked means the model's default again.
  history.push(m2, user("once more"));
  await until(() => codexPool().some(p => p.state === "idle" && p.consumed.length === 4));
  await turn(model, [read, bash], history);
  assert.equal((await of("thread")).length, 2, "the same process went on");
  assert.deepEqual((await of("turn")).map(e => e.effort), ["low", "max", "medium"]);
  assert.equal(codexEffort("max", ["low", "medium", "high"]), "high");
  assert.equal(codexEffort("low", ["medium", "high"]), "medium");
  assert.equal(codexEffort(undefined, ["low"]), undefined);
});

test("cancelling a GPT turn ends its process", async t => {
  const {models} = await setupCodex(t);
  const controller = new AbortController();
  const stream = codex.stream(models[0], normalizeContext({messages: [user("HANG")]}), {signal: controller.signal});
  await until(() => codexPool().length === 1);
  const pid = codexPool()[0].pid!;
  controller.abort("cancelled");
  for await (const _ of stream);
  assert.equal((await stream.result()).stopReason, "aborted");
  await until(() => !alive(pid) && codexPool().length === 0);
});

test("code mode, unknown tools, failures and paid credits", async t => {
  const {models} = await setupCodex(t);
  const model = models[0];
  const code = await turn(model, [read], [user("CODE")]);
  assert.equal(code.stopReason, "error");
  assert.match(code.errorMessage ?? "", /Codex used code mode \(custom_tool_call exec\)/);
  assert.equal(codexPool().length, 0, "nothing more runs in that process");

  const unknown = await turn(model, [read], [user("UNKNOWN")]);
  assert.equal(unknown.stopReason, "toolUse");
  assert.equal(unknown.content.find(b => b.type === "toolCall")?.type === "toolCall" && (unknown.content.find(b => b.type === "toolCall") as any).name, "nope");
  await until(() => codexPool().length === 0); // Codex answered the call itself

  for (const [kind, expected] of [["contextWindowExceeded", "context"], ["usageLimitExceeded", "quota"], ["unauthorized", "login"], ["serverOverloaded", "overloaded"]]) {
    const failed = await turn(model, [], [user("FAIL " + kind)]);
    assert.equal(failed.stopReason, "error");
    assert.equal(codexCode(failed.errorMessage ?? ""), expected, failed.errorMessage);
  }
  const paid = await turn(model, [], [user("CREDITS")]);
  assert.equal(codexCode(paid.errorMessage ?? ""), "quota", paid.errorMessage);
  await writeSettings(process.env.HOME!, {server: {codex: codexFixture, allowUsageCredits: true}});
  assert.deepEqual(texts(await turn(model, [], [user("CREDITS")])), ["paid"]);
});

test("a Codex that will not initialize is ended, with its home", async t => {
  const {of} = await setupCodex(t);
  process.env.TEST_CODEX_INIT = "fail";
  t.after(() => { delete process.env.TEST_CODEX_INIT; });
  await assert.rejects(CodexProcess.start(), /unsupported capability/);
  const start = (await of("start")).at(-1);
  await until(() => !alive(start.pid) && !existsSync(start.home));
});

test("the login check reads the user's Codex home and needs its auth.json", async t => {
  const {userHome} = await setupCodex(t);
  assert.deepEqual(await getCodexStatus(), {available: true, loggedIn: true, diagnostic: false});
  process.env.TEST_CODEX_LOGIN = "out";
  assert.equal((await getCodexStatus()).loggedIn, false);
  delete process.env.TEST_CODEX_LOGIN;
  await rm(join(userHome, "auth.json"));
  const keyring = await getCodexStatus();
  assert.deepEqual([keyring.loggedIn, keyring.diagnostic], [false, false]);
  assert.match(keyring.detail ?? "", /auth\.json/);
  await writeSettings(process.env.HOME!, {server: {codex: join(userHome, "missing-codex")}});
  assert.equal((await getCodexStatus()).available, false);
});
