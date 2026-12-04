// Opt-in acceptance of the DeepSeek Harness plugin against the real C this machine's
// ~/.a-tether/settings.json points to, with C's real model accounts. Needs Node 24
// (DSH's requirement) and pnpm on PATH (DSH installs plugins with it):
//
//   fnm exec --using=24 node tests/live-dsh.mjs [--model <id>]... [--shots <dir>] [--dsh <version>]
//
// It packs @a-tether/dsh as npm would publish it, installs the tarball into a DSH that
// lives in a temporary HOME and DSH_HOME, and asks each model (by default C's first
// Claude and first GPT model) to read, edit and run pwd in a scratch project through
// `dsh headless`, then to continue the session. With --shots it also boots `dsh web`,
// checks the status light and the Models card in Chrome, fixes a wrong token through
// the card, and saves screenshots there.
import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {homedir, tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 24 || (major === 24 && minor < 22)) throw new Error("DSH needs Node 24.22.3 or later: run with `fnm exec --using=24 node tests/live-dsh.mjs`");
try { execFileSync("pnpm", ["--version"], {stdio: "ignore"}); }
catch { throw new Error("DSH installs plugins with pnpm: put pnpm on PATH (npm install -g pnpm)"); }

const arg = name => process.argv.flatMap((a, i) => a === name ? [process.argv[i + 1]] : []);
const dshVersion = arg("--dsh")[0] ?? "0.2.2-rc.5";
const shots = arg("--shots")[0];
// Only the browser part, when iterating on it.
const webOnly = process.argv.includes("--web-only");
const root = fileURLToPath(new URL("../", import.meta.url));
const realHome = homedir();
const settings = JSON.parse(await readFile(join(realHome, ".a-tether", "settings.json"), "utf8").catch(() => "{}"));
if (!settings.token) throw new Error("Configure this machine first: npx -y @a-tether/pi login <token>");
const url = settings.client?.url ?? "http://127.0.0.1:" + (settings.server?.port ?? 7310);
const headers = {authorization: "Bearer " + settings.token, "a-tether-protocol": "5"};
const listed = await (await fetch(url + "/v1/models", {headers})).json();
if (!Array.isArray(listed) || !listed.length) throw new Error("C lists no models: " + JSON.stringify(listed));
const models = arg("--model").length ? arg("--model")
  : [listed.find(m => m.id.startsWith("claude"))?.id, listed.find(m => m.id.startsWith("gpt"))?.id].filter(Boolean);
for (const model of models) if (!listed.some(m => m.id === model)) throw new Error(`C has no model ${model}`);
const sessions = async () => (await (await fetch(url + "/v1/health", {headers})).json()).sessions;

const dir = await realpath(await mkdtemp(join(tmpdir(), "a-tether-live-dsh-")));
const dshHome = join(dir, "dsh");
await mkdir(join(dir, ".a-tether"), {mode: 0o700});
await writeFile(join(dir, ".a-tether", "settings.json"), JSON.stringify(settings), {mode: 0o600});
// DSH, its plugin and A-tether's settings live in the temporary HOME; npm's download
// cache stays the user's, so DSH is not fetched again.
const env = {PATH: process.env.PATH, HOME: dir, DSH_HOME: dshHome, npm_config_cache: join(realHome, ".npm"), NO_COLOR: "1"};
const dsh = (args, options = {}) => spawn("npx", ["-y", `@deepseek-ai/dsh@${dshVersion}`, ...args], {env, ...options});
async function run(args, cwd) {
  const child = dsh(args, {cwd, stdio: ["ignore", "pipe", "pipe"]});
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const lines = [];
  for await (const line of createInterface({input: child.stdout})) lines.push(line);
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error(`dsh ${args.slice(0, 3).join(" ")} exited ${code}:\n${stderr.slice(-2000)}`);
  return lines;
}

let web, page, browser;
try {
  execFileSync("npm", ["run", "build"], {cwd: root, stdio: "ignore"});
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "./packages/dsh", "--pack-destination", dir, "--json"], {cwd: root, encoding: "utf8"}));
  const tarball = join(dir, packed.filename);
  console.log(`Plugin: ${packed.name}@${packed.version} (${packed.files.length} files); DSH ${dshVersion}; models: ${models.join(", ")}`);
  for (const profile of ["headless", ...(shots ? ["web"] : [])]) await run(["plugin", "--profile", profile, "add", tarball], dir);
  console.log("PASS the packed plugin installs into DSH");

  for (const model of webOnly ? [] : models) {
    await writeFile(join(dshHome, "profiles", "headless", "cordis.patch.yml"),
      `- id: agent-default-model\n  config:\n    provider: a-tether\n    model: ${model}\n`);
    const project = join(dir, "project-" + model);
    await mkdir(project);
    const marker = randomBytes(12).toString("hex");
    const expected = "VERIFIED-" + marker;
    await writeFile(join(project, "marker.txt"), marker + "\n");
    const before = await sessions();
    const events = (await run(["headless", "--json", "--permission-mode", "workspace-write", "--approval-policy", "never",
      "Use the tools read, edit and bash exactly once each, in this order. Use read on marker.txt. Use edit to prefix its exact random line with VERIFIED-. " +
      "Use bash once to run pwd. Reply with only the edited line of marker.txt."], project)).map(line => JSON.parse(line));
    const calls = events.filter(e => e.type === "tool_call").map(e => e.tool);
    const results = events.filter(e => e.type === "tool_result");
    const final = events.find(e => e.type === "final");
    const steps = events.filter(e => e.type === "status" && e.phase === "step_start").length;
    assert.ok(events.some(e => e.type === "text"), "text streamed");
    assert.deepEqual(calls, ["read", "edit", "bash"], JSON.stringify(calls));
    assert.ok(results.every(r => r.status === "completed"), JSON.stringify(results.map(r => r.status)));
    assert.equal((await readFile(join(project, "marker.txt"), "utf8")).trim(), expected);
    // bash ran in the project. DSH steers models to its read tool instead of `cat`, and
    // GPT follows that, so the edited content is checked in the file and the answer.
    const bash = JSON.stringify(results[2]?.result);
    const command = JSON.stringify(events.filter(e => e.type === "tool_call")[2]?.input);
    assert.ok(bash.includes(project), `bash ${command} returned ${bash}`);
    assert.ok(final?.text.includes(expected), final?.text);
    const after = await sessions();
    // A new session also gets its title from C: one more small request and process.
    const counts = `${steps} requests, started +${after.started - before.started}, reused +${after.reused - before.reused}`;
    assert.ok(after.started - before.started <= 2, "the tool loop kept one process: " + counts);
    assert.ok(after.reused - before.reused >= steps - 1, "each tool result went to the waiting process: " + counts);
    console.log(`PASS ${model}: read -> edit -> bash in DSH, file, cwd and answer match (${counts})`);

    // The next message, from a new DSH process: only what is new goes up, and C's
    // process for this conversation continues it.
    const sessionId = events.find(e => e.type === "session").sessionId;
    const start = await sessions();
    const next = (await run(["headless", "--json", "--session-id", sessionId, "What was the random line before you edited it? Reply with just that line."], project))
      .map(line => JSON.parse(line)).find(e => e.type === "final");
    const end = await sessions();
    assert.ok(next?.text.includes(marker), next?.text);
    assert.deepEqual([end.started - start.started, end.reused - start.reused], [0, 1], "the session continued in the same process");
    console.log(`PASS ${model}: the next message in the session continued the same model process`);
  }

  if (shots) {
    await mkdir(shots, {recursive: true});
    const port = await free();
    // A wrong token first: the light and the card say so, and the card fixes it.
    await writeFile(join(dir, ".a-tether", "settings.json"), JSON.stringify({...settings, token: "x".repeat(40)}), {mode: 0o600});
    // DSH puts its default workspace under the system's Documents folder, whatever HOME
    // says: keep it in the temporary directory too.
    await mkdir(join(dir, "documents"));
    await writeFile(join(dshHome, "profiles", "web", "cordis.patch.yml"),
      `- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(join(dir, "documents"))}\n`);
    web = dsh(["web", "--no-open", "--port", String(port)], {cwd: dir, stdio: ["ignore", "pipe", "pipe"]});
    let address;
    for await (const line of createInterface({input: web.stdout})) { address = /https?:\/\/\S+token=\S+/.exec(line)?.[0]; if (address) break; }
    page = await chrome(address);
    const read = expression => page.eval(expression);
    // The page loads, the light appears, then DSH's preview notice, whose button is
    // enabled after a few seconds.
    for (let i = 0; i < 60 && !await read(`!!document.querySelector("[data-a-tether-status]")`); i++) await delay(500);
    for (let i = 0; i < 30 && await read(`document.body.innerText.includes("预览版说明")`); i++) { await page.click("继续"); await delay(1000); }
    // The light says "connecting" until the plugin's first ping is back.
    const light = `document.querySelector("[data-a-tether-status]")?.getAttribute("data-a-tether-status")`;
    for (let i = 0; i < 30 && await read(light) === "unknown"; i++) await delay(500);
    const wrong = await read(light);
    assert.equal(wrong, "token", "the light shows the wrong token");
    await page.shot(join(shots, "dsh-light-token.png"));
    for (const label of ["更多", "设置", "模型"]) { await page.click(label); await delay(1500); }
    assert.ok(await read(`!!document.querySelector("[data-a-tether-form]")`), "the Models card has the form");
    assert.match(await read(`[...document.querySelectorAll("[role=alert]")].map(e => e.textContent).join(" ")`), /令牌未配置或与 C 不一致/);
    await page.shot(join(shots, "dsh-models-token.png"));
    await read(`document.querySelector("[data-a-tether-form] input[name=token]").focus()`);
    await page.type(settings.token);
    await read(`document.querySelector("[data-a-tether-form] button[type=submit]").click()`);
    await delay(3000);
    assert.equal(await read(`document.querySelector("[data-a-tether-result]")?.getAttribute("data-a-tether-result")`), "ok",
      await read(`document.querySelector("[data-a-tether-result]")?.textContent`));
    assert.equal(JSON.parse(await readFile(join(dir, ".a-tether", "settings.json"), "utf8")).token, settings.token);
    await page.shot(join(shots, "dsh-models-saved.png"));
    await page.key("Escape");
    await delay(2500);
    assert.match(await read(`document.querySelector("[data-a-tether-status]")?.getAttribute("data-a-tether-status")`), /^(ok|unstable)$/);
    await page.shot(join(shots, "dsh-light-ok.png"));
    console.log("PASS the status light and the Models card: a wrong token shown, fixed through the card, connected; screenshots in " + shots);
  }
} finally {
  await page?.close();
  if (browser && browser.exitCode === null) { browser.kill(); await Promise.race([once(browser, "exit"), delay(5000)]); }
  web?.kill("SIGINT");
  if (web) await Promise.race([once(web, "close"), delay(8000)]);
  await rm(dir, {recursive: true, force: true});
}

async function free() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const {port} = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

// Headless Chrome over the DevTools protocol: enough to look at DSH's page.
async function chrome(address) {
  const port = await free();
  const binary = process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome";
  const profile = await mkdtemp(join(dir, "chrome-"));
  const child = browser = spawn(binary, ["--headless=new", "--disable-gpu", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--window-size=1400,900", "about:blank"], {stdio: "ignore"});
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await delay(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === "page"); } catch {}
  }
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(resolve => { socket.onopen = resolve; });
  let id = 0;
  const pending = new Map();
  socket.onmessage = event => { const message = JSON.parse(event.data); pending.get(message.id)?.(message); pending.delete(message.id); };
  const call = (method, params = {}) => new Promise(resolve => { const n = ++id; pending.set(n, resolve); socket.send(JSON.stringify({id: n, method, params})); });
  await call("Page.enable");
  await call("Page.navigate", {url: address});
  const evaluate = async expression => (await call("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true})).result?.result?.value;
  return {
    eval: evaluate,
    // Clicks the innermost element whose text starts with the label, as a user would.
    click: label => evaluate(`(() => { const el = [...document.querySelectorAll("button,a,[role=button],[role=menuitem],li,div,span")]
      .filter(e => e.children.length < 5 && e.textContent.trim().startsWith(${JSON.stringify(label)}) && e.textContent.trim().length < ${label.length + 12}).pop();
      el?.click(); return !!el; })()`),
    type: text => call("Input.insertText", {text}),
    key: key => call("Input.dispatchKeyEvent", {type: "keyDown", key}).then(() => call("Input.dispatchKeyEvent", {type: "keyUp", key})),
    shot: async file => writeFile(file, Buffer.from((await call("Page.captureScreenshot", {format: "png"})).result.data, "base64")),
    close: async () => { socket.close(); },
  };
}
