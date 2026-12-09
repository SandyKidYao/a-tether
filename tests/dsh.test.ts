// The DeepSeek Harness plugin against a full C in this process, both backends behind
// their offline fixtures. A small host stands in for DSH: it registers what the plugin
// registers, serves its routes, and drives the adapter the way DSH's agent loop does,
// through DSH's own BlockAssembler and a JSON round trip for persistence.
import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createServer as createHttpServer, type IncomingMessage, type ServerResponse} from "node:http";
import {createServer} from "node:net";
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {BlockAssembler, LlmError, type GenerateOptions, type LlmConfigurableProvider, type Message as DshMessage, type StreamChunk} from "@deepseek-ai/dsh-llm";
import {claudeCode} from "../src/backends/claude-code/index.ts";
import {codex} from "../src/backends/codex/index.ts";
import {combine} from "../src/backends/combined.ts";
import {link} from "../src/client/link.ts";
import {encodeContext} from "../src/client/turn.ts";
import {ATetherAdapter, badgeOf} from "../src/frontends/dsh/adapter.ts";
import {apply, Config, parseLogin, settingsPath, statusPath, type Context} from "../src/frontends/dsh/index.ts";
import {provider, toPiMessages} from "../src/frontends/dsh/translate.ts";
import {runServer} from "../src/server/http.ts";
import type {Monitor} from "../src/server/monitor.ts";
import {header, limitText, protocol} from "../src/shared/protocol.ts";
import {useHome, writeSettings} from "./helpers.ts";

const claudeFixture = fileURLToPath(new URL("./fixtures/console-claude.mjs", import.meta.url));
const codexFixture = fileURLToPath(new URL("./fixtures/codex.mjs", import.meta.url));

async function until(predicate: () => boolean | Promise<boolean>, what = "condition") {
  for (let i = 0; i < 400; i++) { if (await predicate()) return; await delay(20); }
  assert.fail("Timed out waiting for " + what);
}
async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as {port: number}).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  return port;
}

// A temporary HOME whose settings point A at a port where C may or may not run yet.
async function home(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "tether-dsh-"));
  const port = await freePort();
  const token = randomUUID();
  const userHome = join(dir, ".codex");
  await mkdir(userHome);
  await writeFile(join(userHome, "auth.json"), "{}");
  const saved = Object.fromEntries(["TEST_LOG", "CODEX_HOME", "TEST_CODEX_LOGIN"].map(k => [k, process.env[k]]));
  Object.assign(process.env, {TEST_LOG: join(dir, "log.jsonl"), CODEX_HOME: userHome});
  delete process.env.TEST_CODEX_LOGIN;
  useHome(t, dir);
  await writeSettings(dir, {token, server: {port, claude: claudeFixture, codex: codexFixture}});
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir, {recursive: true, force: true});
  });
  return {dir, port, token};
}

// A full C on the port the settings name.
async function startC(t: TestContext, {port, token}: {port: number; token: string}) {
  let monitor!: Monitor, stop!: () => void, ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const running = runServer(combine([claudeCode, codex]), {token, host: "127.0.0.1", port, console: (m, s) => {
    monitor = m; stop = s; ready();
    return () => {};
  }});
  let stopped = false;
  const halt = async () => { if (stopped) return; stopped = true; stop?.(); await running.catch(() => {}); };
  t.after(halt);
  await started;
  const health = async () => (await fetch(`http://127.0.0.1:${port}/v1/health`,
    {headers: {authorization: "Bearer " + token, [header.protocol]: protocol}})).json();
  return {monitor: () => monitor, health, halt};
}

type Route = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
type Command = {name: string; recordInput?: boolean; handler(invocation: {rawInput: string; signal?: AbortSignal}): Promise<{kind: string; text?: string}>};
// The part of DSH the plugin talks to. Its web server is real; a request is DSH's own
// browser session when it carries the cookie `dsh=1`.
async function host(t: TestContext) {
  const disposers: (() => void | Promise<void>)[] = [];
  const routes = new Map<string, Route>();
  const commands = new Map<string, Command>();
  const directory: LlmConfigurableProvider[][] = [];
  const events: unknown[][] = [];
  let adapter!: ATetherAdapter;
  const web = createHttpServer((req, res) => {
    const route = routes.get(new URL(req.url!, "http://x").pathname);
    if (route) return void route(req, res);
    res.statusCode = 404;
    res.end();
  }).listen(0, "127.0.0.1");
  await once(web, "listening");
  const base = `http://127.0.0.1:${(web.address() as {port: number}).port}`;
  const services = {
    commands: {register(definition: Command) { commands.set(definition.name, definition); return () => commands.delete(definition.name); }},
    webServer: {register(route: {path: string; handler: Route}) { routes.set(route.path, route.handler); return () => routes.delete(route.path); }},
    connection: {requestRejection: (req: {headers: IncomingMessage["headers"]}) => (req.headers.cookie ?? "").includes("dsh=1") ? undefined : 401 as const},
  };
  const ctx: Context = {
    llm: {
      registerConfigurableProviders(entries) {
        directory.push([...entries]);
        return Object.assign(() => {}, {replace(next: readonly LlmConfigurableProvider[]) { directory.push([...next]); }});
      },
      registerAdapter(_providers, registered) { adapter = registered as ATetherAdapter; },
    },
    effect(setup) { disposers.push(setup()); },
    inject(_names, run) { run({...ctx, ...services}); },
    emit(...args) { events.push(args); },
    get: () => undefined,
    fiber: {entry: {options: {id: "a-tether"}}},
  };
  let disposed = false;
  const dispose = async () => { if (disposed) return; disposed = true; for (const d of disposers.reverse()) await d(); };
  t.after(async () => { await dispose(); web.close(); });
  // As DSH passes it: the schema's defaults, each field a live value read with get().
  const config = Config({}) as {statusBadge: {get(): boolean}};
  assert.equal(config.statusBadge.get(), true, "the badge is on by default");
  apply(ctx, config);
  return {adapter, routes, commands, directory, events, dispose, base,
    web: (path: string, init: RequestInit = {}, session = true) => fetch(base + path, {...init, headers: {...(session ? {cookie: "dsh=1"} : {}), ...init.headers}})};
}

// One request as DSH's agent loop makes it: chunks into the assembler, the message with
// the envelope on its source, then stored and read back as JSON.
async function generate(adapter: ATetherAdapter, model: string, messages: DshMessage[], extra: Partial<GenerateOptions> = {}) {
  const assembler = new BlockAssembler();
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.stream({provider, model, messages, tools: [tool("read"), tool("bash")], ...extra} as GenerateOptions)) {
    chunks.push(chunk);
    assembler.push(chunk);
  }
  const replayState = assembler.replayState;
  const message = JSON.parse(JSON.stringify(assembler.message({provider, model, ...(replayState ? {replayState} : {})}))) as Extract<DshMessage, {role: "assistant"}>;
  return {message, chunks, finish: assembler.finish};
}
const tool = (name: string) => ({name, description: name, parameters: {type: "object", properties: {n: {type: "number"}}}});
let ids = 0;
const sys = (text: string) => ({id: "s" + ++ids, role: "system", content: [{type: "text", text}], source: {kind: "system-prompt"}}) as unknown as DshMessage;
const user = (text: string) => ({id: "u" + ++ids, role: "user", content: [{type: "text", text}], source: {kind: "user"}}) as unknown as DshMessage;
const results = (reply: Extract<DshMessage, {role: "assistant"}>) => reply.content.flatMap(block => block.type === "tool-call"
  ? [{id: "r" + ++ids, role: "tool", toolCallId: block.id, content: [{type: "text", text: "ran " + block.name}], source: {kind: "tool", callId: block.id}} as unknown as DshMessage] : []);
const textOf = (message: Extract<DshMessage, {role: "assistant"}>) => message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("");

test("S2 S1 S12 without C the picker lists nothing and the Models row says why; once C answers, its models appear with the link's state", {timeout: 60000}, async t => {
  const where = await home(t);
  const dsh = await host(t);
  await link.ping();
  assert.equal(link.state, "down");
  await until(() => !!dsh.directory.at(-1)?.[0].error, "the Models row error");
  assert.match(dsh.directory.at(-1)![0].error!, /^无法连接 C（http:\/\/127\.0\.0\.1:\d+）/);
  assert.deepEqual(await dsh.adapter.listModels(provider), []);

  await startC(t, where);
  const updates = dsh.events.length;
  await link.ping();
  await until(() => dsh.events.length > updates && dsh.adapter.models.length > 0, "models-updated after C came up");
  assert.deepEqual(dsh.events.at(-1), ["llm/models-updated", provider]);
  assert.equal(dsh.directory.at(-1)![0].error, undefined);
  const models = await dsh.adapter.listModels(provider);
  assert.deepEqual(models.map(m => m.id), ["claude-opus-5-5", "gpt-test-1", "gpt-test-2"]);
  // The link's state as it is: right after C was unreachable the lost pings still count.
  assert.deepEqual(models[0].badge, badgeOf(link));
  // The state only: a delay here would be the one of the last listing, while the
  // sidebar shows the current one.
  assert.deepEqual(models[0].badge, (link.state as string) === "ok" ? {text: "已连接", tone: "success"} : {text: "网络不稳", tone: "warning"});
  assert.ok(["ok", "unstable"].includes(link.state));
  const resolved = await dsh.adapter.resolveModel(provider, "gpt-test-1");
  assert.ok(resolved.context?.contextWindow && resolved.context.contextWindow > 0);
  const listedByC = dsh.adapter.models.find(m => m.id === "gpt-test-1")!;
  assert.ok(listedByC.maxTokens! > 0);
  assert.equal(resolved.defaultMaxTokens, listedByC.maxTokens, "DSH asks for C's output limit when it sets none, as Pi does");
  assert.deepEqual(resolved.reasoning?.efforts.map(e => e.id), ["low", "medium", "high", "xhigh", "max"]);
});

for (const [backend, model, ask, answer] of [["Codex", "gpt-test-1", "TOOLS read,bash", /^got: /], ["Claude Code", "claude-opus-5-5", "CALL", /./]] as const) {
  test(`S3 S4 S5 ${backend}: tools run in DSH, the loop keeps one process on C, and the next message sends only what is new`, {timeout: 60000}, async t => {
    const where = await home(t);
    const c = await startC(t, where);
    const dsh = await host(t);
    await dsh.adapter.refresh();
    // The backends count across the tests of this file: compare against the start.
    const before = (await c.health()).sessions;
    // The fixtures answer by the last user input, and Codex joins consecutive user
    // messages into one: DSH's context messages are covered by dsh-translate.test.ts.
    const history: DshMessage[] = [sys("You are DSH."), user(ask)];
    const first = await generate(dsh.adapter, model, history);
    assert.equal(first.finish.kind, "tool-calls");
    assert.ok(first.message.source.replayState, "C's reply keeps its envelope");
    assert.ok(first.message.content.some(b => b.type === "tool-call"));
    history.push(first.message, ...results(first.message));

    // DSH runs the tools; the results go up with the replies named, not sent back.
    const ahead = encodeContext({messages: toPiMessages({messages: history, tools: [tool("read"), tool("bash")]})});
    assert.ok(ahead.wire.base, "C already holds the start of this history");
    assert.ok(ahead.wire.add.some(item => typeof item === "object" && item !== null && "$ref" in item), "C's own reply goes by its digest");
    const second = await generate(dsh.adapter, model, history);
    assert.equal(second.finish.kind, "stop");
    assert.match(textOf(second.message), answer);
    history.push(second.message, user("thanks"));
    const third = await generate(dsh.adapter, model, history);
    assert.equal(third.finish.kind, "stop");

    const sessions = (await c.health()).sessions;
    assert.equal(sessions.started - before.started, 1, "one process for the whole conversation");
    assert.equal(sessions.reused - before.reused, 2, "the tool results and the next message continue it");
  });
}

test("S7 a session-title request and a compacted history: C answers both, the compacted one from its whole history", {timeout: 60000}, async t => {
  const where = await home(t);
  const c = await startC(t, where);
  const dsh = await host(t);
  await dsh.adapter.refresh();
  const before = (await c.health()).sessions;
  const title = await generate(dsh.adapter, "gpt-test-1", [{role: "user", content: [{type: "text", text: "say hi"}]} as unknown as DshMessage],
    {system: "Write a short title.", tools: [], purpose: "session-title" as never, sessionId: "session-1" as never});
  assert.equal(textOf(title.message), "echo: say hi");

  const history: DshMessage[] = [sys("Base."), user("one")];
  const first = await generate(dsh.adapter, "gpt-test-1", history);
  history.push(first.message, user("two"));
  await generate(dsh.adapter, "gpt-test-1", history);
  // Compaction: DSH replaces the history with a summary and keeps going.
  const compacted: DshMessage[] = [sys("Base."), user("Summary of the conversation so far."), sys("Context was compacted."), user("three")];
  const after = await generate(dsh.adapter, "gpt-test-1", compacted);
  // No reply left in the history, so Codex takes all of it as one input: the summary,
  // the later system message as a reminder, and the new message.
  assert.equal(textOf(after.message), "echo: Summary of the conversation so far.\n<system-reminder>\nContext was compacted.\n</system-reminder>\nthree");
  assert.equal((await c.health()).sessions.started - before.started, 3, "the title, the conversation and the compacted history each get a process");
});

test("S8 stopping in DSH ends the turn on C at once", {timeout: 60000}, async t => {
  const where = await home(t);
  const c = await startC(t, where);
  const dsh = await host(t);
  await dsh.adapter.refresh();
  const controller = new AbortController();
  const pending = generate(dsh.adapter, "gpt-test-1", [sys("Base."), user("HANG")], {signal: controller.signal});
  await until(() => c.monitor().active.size === 1, "the turn running on C");
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof LlmError && error.code === "ABORTED");
  await until(() => c.monitor().active.size === 0, "C ending the turn");
});

test("S10 C's errors reach DSH with the codes it compacts on, retries or shows", {timeout: 60000}, async t => {
  const where = await home(t);
  await startC(t, where);
  const dsh = await host(t);
  await dsh.adapter.refresh();
  const failure = async (text: string) => {
    try { await generate(dsh.adapter, "gpt-test-1", [sys("Base."), user(text)]); }
    catch (error) { return error as LlmError; }
    assert.fail("expected a failure");
  };
  const context = await failure("FAIL contextWindowExceeded");
  assert.equal(context.code, "CONTEXT_WINDOW_EXCEEDED");
  assert.match(context.message, /DSH 会压缩/);
  assert.doesNotMatch(context.message, /Pi/);
  const quota = await failure("FAIL usageLimitExceeded");
  assert.equal(quota.code, "QUOTA");
  assert.match(quota.message, /^Codex 的额度/);
  await writeSettings(where.dir, {token: randomUUID(), server: {port: where.port}});
  const token = await failure("hi");
  assert.equal(token.code, "INVALID_CREDENTIAL");
  assert.match(token.message, /设置 → 模型 → A-tether|\/a-tether-login/, "DSH users are told where to fix it in DSH");
  assert.doesNotMatch(token.message, /login 命令/);
});

test("S11 S13 the login command and the browser routes save to settings.json, never show the token, and need DSH's session", {timeout: 60000}, async t => {
  const where = await home(t);
  await startC(t, where);
  const dsh = await host(t);
  assert.equal(dsh.commands.get("a-tether-login")?.recordInput, false, "the token stays out of the session log");
  assert.deepEqual(parseLogin("  tok  http://h:1 "), {token: "tok", url: "http://h:1"});
  const file = join(where.dir, ".a-tether", "settings.json");

  // A wrong token first, then the right one through the command.
  await writeSettings(where.dir, {token: "x".repeat(40), server: {port: where.port, claude: claudeFixture, codex: codexFixture}});
  await link.ping();
  assert.equal(link.state, "token");
  const login = await dsh.commands.get("a-tether-login")!.handler({rawInput: ` ${where.token} http://127.0.0.1:${where.port}`});
  assert.equal(login.kind, "success");
  assert.match(login.text!, /^已保存令牌和地址。A-tether (● 已连接|◐ 网络不稳) \d+ ms/);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.token, where.token);
  assert.equal(saved.client.url, `http://127.0.0.1:${where.port}`);
  assert.equal(saved.server.port, where.port, "other fields stay");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await dsh.commands.get("a-tether-login")!.handler({rawInput: ""})).kind, "error");
  assert.match((await dsh.commands.get("a-tether-login")!.handler({rawInput: "short"})).text!, /令牌必须是至少 32 个字符/);

  const status = await dsh.commands.get("a-tether-status")!.handler({rawInput: ""});
  assert.equal(status.kind, "success");
  assert.match(status.text!, /^C 上：Claude Code 已登录 · Codex 已登录/);
  assert.ok(status.text!.split("\n").length > 2, "a multi-line report");

  // The browser half: DSH's session required, the token never sent to the page.
  assert.equal((await dsh.web(statusPath, {}, false)).status, 401);
  assert.equal((await dsh.web(settingsPath, {method: "POST", body: "{}", headers: {"content-type": "application/json"}}, false)).status, 401);
  const shown = await (await dsh.web(statusPath)).json();
  assert.ok(shown.state === "ok" || shown.state === "unstable");
  assert.equal(shown.configured, true);
  assert.equal(shown.url, `http://127.0.0.1:${where.port}`);
  assert.match(shown.text, /^A-tether (● 已连接|◐ 网络不稳)/);
  assert.ok(!JSON.stringify(shown).includes(where.token));
  assert.equal((await dsh.web(settingsPath, {method: "POST", body: "token=x"})).status, 415);
  const bad = await dsh.web(settingsPath, {method: "POST", body: JSON.stringify({url: "ftp://nope"}), headers: {"content-type": "application/json"}});
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /C 的地址必须形如/);
  // A body over the limit gets an answer, not a reset connection.
  const huge = await dsh.web(settingsPath, {method: "POST", body: JSON.stringify({token: "x".repeat(64 * 1024)}), headers: {"content-type": "application/json"}});
  assert.equal(huge.status, 413);
  const other = randomUUID();
  const ok = await dsh.web(settingsPath, {method: "POST", body: JSON.stringify({token: other, url: ""}), headers: {"content-type": "application/json"}});
  assert.equal(ok.status, 200);
  const answer = await ok.json();
  assert.equal(answer.state, "token", "C refuses the new token and the answer says so at once");
  assert.ok(!JSON.stringify(answer).includes(other));
  assert.equal(JSON.parse(await readFile(file, "utf8")).token, other);
  assert.equal(JSON.parse(await readFile(file, "utf8")).client.url, `http://127.0.0.1:${where.port}`, "an empty address leaves it as it was");
});

test("S14 when DSH quits, the plugin says goodbye and C marks this A as gone", {timeout: 60000}, async t => {
  const where = await home(t);
  const c = await startC(t, where);
  const dsh = await host(t);
  await link.ping();
  await until(() => [...c.monitor().clients.values()].length === 1, "C seeing this A");
  await dsh.dispose();
  await until(() => [...c.monitor().clients.values()].every(client => client.left !== undefined), "C marking the A as gone");
});

test("S14 a plugin reload: the old instance's goodbye does not leave the new one without heartbeats", {timeout: 60000}, async t => {
  const where = await home(t);
  const c = await startC(t, where);
  const old = await host(t);
  await link.ping();
  // DSH starts the new instance while the old one is still saying goodbye.
  const goodbye = old.dispose();
  const next = await host(t);
  await goodbye;
  const before = [...c.monitor().clients.values()].at(-1)?.lastSeen ?? 0;
  await until(() => ([...c.monitor().clients.values()].at(-1)?.lastSeen ?? 0) > before && [...c.monitor().clients.values()].at(-1)?.left === undefined,
    "a ping after the goodbye, so C sees this A as back");
  assert.ok(next.adapter);
});

test("S2 C answers pings but not the first model listing: the models come with a later ping", {timeout: 60000}, async t => {
  const where = await home(t);
  await startC(t, where);
  const dsh = await host(t);
  // The first listing times out; the link itself is fine.
  (dsh.adapter as unknown as {deps: {timeout?: number}}).deps.timeout = 1;
  await dsh.adapter.refresh();
  assert.equal(dsh.adapter.models.length, 0);
  (dsh.adapter as unknown as {deps: {timeout?: number}}).deps.timeout = 3000;
  const updates = dsh.events.length;
  await link.ping();
  await link.ping();
  await until(() => dsh.adapter.models.length > 0 && dsh.events.length > updates, "models after a later ping");
});

test("S14 a plugin reload where the new instance starts first: heartbeats go on after the old one's goodbye", {timeout: 60000}, async t => {
  const where = await home(t);
  // Beats every second, so two of them fit in a short test.
  await writeSettings(where.dir, {token: where.token, server: {port: where.port, claude: claudeFixture, codex: codexFixture, heartbeatInterval: 1, heartbeatTimeout: 4}});
  const c = await startC(t, where);
  const old = await host(t);
  await link.ping();
  const next = await host(t);
  await old.dispose();
  const client = () => [...c.monitor().clients.values()].at(-1)!;
  const seen: number[] = [];
  await until(() => {
    const at = client().lastSeen;
    if (client().left === undefined && !seen.includes(at)) seen.push(at);
    return seen.length >= 3;
  }, "pings after the goodbye, beat after beat");
  assert.equal(client().left, undefined);
  assert.ok(next.adapter);
});

test("S10 a model whose usage limit is reached on C says so in the picker, unless the link is in trouble", async () => {
  const limit = {reason: "quota", until: Date.now() + 60 * 60_000};
  const badges = async (state: "ok" | "unstable" | "down", shown = true) => {
    const adapter = new ATetherAdapter({link: {state, rtt: undefined} as never, badge: () => shown});
    adapter.refresh = async () => [{id: "limited", limit}, {id: "free"}];
    return (await adapter.listModels(provider)).map(m => m.badge);
  };
  const said = {text: limitText(limit)!, tone: "warning"};
  assert.deepEqual(await badges("ok"), [said, {text: "已连接", tone: "success"}]);
  assert.deepEqual(await badges("unstable"), [said, {text: "网络不稳", tone: "warning"}], "an unstable link still lists C's models of now");
  assert.deepEqual(await badges("down"), [badgeOf({state: "down"}), badgeOf({state: "down"})], "C's list may be stale");
  assert.deepEqual(await badges("ok", false), [said, undefined], "statusBadge hides the link's state, not the limit");
});

test("S12 the tag beside the models says the link's state, never a delay that would go stale", () => {
  const tags = Object.fromEntries((["ok", "unstable", "down", "token", "version", "login", "error", "unknown"] as const)
    .map(state => [state, badgeOf({state})?.text]));
  assert.deepEqual(tags, {ok: "已连接", unstable: "网络不稳", down: "无法连接 C", token: "令牌不对", version: "版本不一致",
    login: "C 上未登录", error: "C 返回错误", unknown: undefined});
  assert.equal(badgeOf({state: "ok"})?.tone, "success");
});
