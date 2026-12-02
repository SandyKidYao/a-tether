// C with both backends: the combined catalog, routing by model, backend names in errors,
// one process limit across backends, and the console showing both.
import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:net";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {normalizeContext, type Message, type Model} from "@earendil-works/pi-ai";
import type {Backend, BackendModel, Health} from "../src/backends/backend.ts";
import {claudeCode} from "../src/backends/claude-code/index.ts";
import {codex} from "../src/backends/codex/index.ts";
import {combine} from "../src/backends/combined.ts";
import {remoteStream} from "../src/frontends/pi/extension.ts";
import {recommendedModel} from "../src/frontends/pi/cli.ts";
import {diagnose} from "../src/client/doctor.ts";
import {runServer} from "../src/server/http.ts";
import type {Monitor} from "../src/server/monitor.ts";
import {newUi, render, snapshot} from "../src/server/tui.ts";
import {width} from "../src/server/text.ts";
import {errorMessage, header, protocol} from "../src/shared/protocol.ts";
import {useHome, writeSettings} from "./helpers.ts";

const claudeFixture = fileURLToPath(new URL("./fixtures/console-claude.mjs", import.meta.url));
const codexFixture = fileURLToPath(new URL("./fixtures/codex.mjs", import.meta.url));
const user = (content: string): Message => ({role: "user", content, timestamp: 0});
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

async function until(predicate: () => boolean) {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(20); }
  assert.fail("Timed out waiting for condition");
}
async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as {port: number}).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  return port;
}

// A full C in this process with both backends behind their offline fixtures.
async function startC(t: TestContext, server: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tether-combined-"));
  const port = await freePort();
  const token = randomUUID();
  const userHome = join(dir, ".codex");
  await mkdir(userHome);
  await writeFile(join(userHome, "auth.json"), "{}");
  const saved = Object.fromEntries(["TEST_LOG", "CODEX_HOME", "TEST_CODEX_LOGIN"].map(k => [k, process.env[k]]));
  Object.assign(process.env, {TEST_LOG: join(dir, "log.jsonl"), CODEX_HOME: userHome}, env);
  if (!env.TEST_CODEX_LOGIN) delete process.env.TEST_CODEX_LOGIN;
  useHome(t, dir);
  await writeSettings(dir, {token, server: {port, claude: claudeFixture, codex: codexFixture, ...server}});
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  let monitor!: Monitor, stop!: () => void, ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const running = runServer(combine([claudeCode, codex]), {token, host: "127.0.0.1", port, console: (m, s) => {
    monitor = m; stop = s; ready();
    return () => {};
  }});
  t.after(async () => {
    stop?.();
    await running.catch(() => {});
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir, {recursive: true, force: true});
  });
  await started;
  const headers = {authorization: "Bearer " + token, [header.protocol]: protocol};
  const get = async (path: string) => (await fetch("http://127.0.0.1:" + port + path, {headers})).json();
  return {monitor, token, get};
}
async function turn(model: Model<string>, messages: Message[]) {
  const stream = remoteStream(model, normalizeContext({systemPrompt: "Be brief.", messages}), {});
  for await (const _ of stream);
  return stream.result();
}
const texts = (m: {content: {type: string; text?: string}[]}) => m.content.flatMap(b => b.type === "text" ? [b.text] : []);

test("C lists Claude's models before Codex's, routes by model and names the backend in errors", {timeout: 60000}, async t => {
  const {get, monitor, token} = await startC(t);
  const models: Model<string>[] = await get("/v1/models");
  assert.deepEqual(models.map(m => m.id), ["claude-opus-5-5", "gpt-test-1", "gpt-test-2"]);
  assert.ok(models.every(m => !("route" in m) && !("backend" in m)), "backend-local fields stay on C");
  const health = await get("/v1/health");
  assert.deepEqual(health.backends, [
    {name: "Claude Code", available: true, loggedIn: true, diagnostic: false},
    {name: "Codex", available: true, loggedIn: true, diagnostic: false}]);

  // S4: the launcher takes C's first model; S20: the link check names both backends.
  assert.equal(await recommendedModel(), "claude-opus-5-5");
  const report = await diagnose(undefined, 5000);
  assert.match(report.lines[0], /^C 上：Claude Code 已登录 · Codex 已登录 · A /);

  const [claude, gpt] = models;
  assert.match(texts(await turn(claude, [user("hi")]))[0] ?? "", /^reply /);
  assert.deepEqual(texts(await turn(gpt, [user("hi")])), ["echo: hi"]);
  const failed = await turn(gpt, [user("FAIL usageLimitExceeded")]);
  assert.equal(failed.errorMessage, errorMessage("quota", "Codex"));
  assert.match(failed.errorMessage ?? "", /^Codex 的额度/);

  const view = snapshot(monitor, {host: "127.0.0.1", port: 7310, token, server: {maxSessions: 16, heartbeatInterval: 10, heartbeatTimeout: 30}});
  assert.deepEqual(view.processes.map(p => p.backend).sort(), ["Claude Code", "Codex"]);
  for (const [cols, rows] of [[150, 45], [80, 24]]) {
    const lines = render(view, newUi(), cols, rows);
    assert.ok(lines.every(line => width(line) <= cols), `fits ${cols} columns`);
    const screen = plain(lines.join("\n"));
    if (cols === 150) {
      assert.match(screen, /Claude Code ● 已登录 │ Codex ● 已登录/);
      assert.match(screen, /模型进程/);
      assert.match(screen, /后端/);
    }
  }
});

test("server.maxSessions counts the processes of both backends", {timeout: 60000}, async t => {
  const {get, monitor} = await startC(t, {maxSessions: 1});
  const [claude, gpt] = await get("/v1/models");
  await turn(claude, [user("hi")]);
  await until(() => (monitor.backend.processes?.() ?? []).some(p => p.backend === "Claude Code" && p.pooled && !p.busy));
  await turn(gpt, [user("hi")]);
  await until(() => monitor.entries.some(e => /回收最久没用的进程/.test(e.text)));
  const left = (monitor.backend.processes?.() ?? []).filter(p => p.pooled);
  assert.deepEqual(left.map(p => p.backend), ["Codex"], "the idle Claude process made room");
});

test("without a Codex login C serves Claude alone and says why on its console", {timeout: 60000}, async t => {
  const {get, monitor, token} = await startC(t, {}, {TEST_CODEX_LOGIN: "out"});
  assert.deepEqual((await get("/v1/models")).map((m: Model<string>) => m.id), ["claude-opus-5-5"]);
  const health = await get("/v1/health");
  assert.equal(health.loggedIn, true);
  assert.deepEqual(health.backends[1], {name: "Codex", available: true, loggedIn: false, diagnostic: false});
  const view = snapshot(monitor, {host: "127.0.0.1", port: 7310, token, server: {maxSessions: 16, heartbeatInterval: 10, heartbeatTimeout: 30}});
  const screen = plain(render(view, newUi(), 150, 45).join("\n"));
  assert.match(screen, /Codex ● 未登录/);
  assert.match(screen, /Codex 尚未登录或登录已失效。在这台电脑上运行 codex login，它的模型暂时不可用。/);
});

// Two stand-in backends for the parts of combine() a full C does not reach easily.
function stub(name: string, ids: string[], state: Partial<Health> = {}) {
  const models = ids.map(id => ({id, route: id, backend: name}) as BackendModel);
  const backend = {
    name, health: {available: true, loggedIn: true, diagnostic: false, ...state} as Health, fail: false, streamed: [] as string[],
    status: async () => backend.health,
    models: async () => { if (backend.fail) throw new Error("catalog down"); return models; },
    stream: (model: BackendModel) => { backend.streamed.push(model.id); return undefined as never; },
    errorCode: () => name === "A" ? "quota" : "context",
    stats: () => ({processes: 1, started: 2, reused: 3}),
  };
  return backend;
}

test("combine keeps a backend's last catalog, knows whose model is gone, and routes by owner", async () => {
  const a = stub("A", ["m1", "shared"]), b = stub("B", ["m2", "shared"]);
  const both = combine([a as unknown as Backend, b as unknown as Backend]);
  const signal = AbortSignal.timeout(5000);
  assert.equal((await both.status()).loggedIn, true);
  assert.deepEqual((await both.models(signal)).map(m => m.id), ["m1", "shared", "m2"], "the first backend wins a shared ID");
  b.fail = true;
  assert.deepEqual((await both.models(signal)).map(m => m.id), ["m1", "shared", "m2"], "a failed refresh keeps B's last catalog");
  const failing = (await both.status()).backends?.[1];
  assert.match(failing?.detail ?? "", /model discovery failed: catalog down/);
  assert.deepEqual([failing?.loggedIn, failing?.diagnostic], [true, true], "logged in, yet its check failed");
  assert.deepEqual(both.warnings?.(), ["B: model discovery failed: catalog down"]);
  b.health = {available: true, loggedIn: false, diagnostic: false};
  await both.status();
  assert.deepEqual((await both.models(signal)).map(m => m.id), ["m1", "shared"]);
  assert.deepEqual(both.unavailable?.("m2"), {code: "login", backend: "B"});
  assert.equal(both.unavailable?.("m1"), undefined);
  assert.equal(both.unavailable?.("never"), undefined);
  both.stream({id: "m2", route: "m2", backend: "B"} as BackendModel, normalizeContext({messages: []}), {});
  assert.deepEqual(b.streamed, ["m2"]);
  assert.equal(both.errorCode("x", {backend: "B"} as BackendModel), "context");
  assert.deepEqual(both.stats?.(), {processes: 2, started: 4, reused: 6});
  a.health = {available: false, loggedIn: false, diagnostic: false};
  const none = await both.status();
  assert.deepEqual([none.available, none.loggedIn], [true, false]);
});
