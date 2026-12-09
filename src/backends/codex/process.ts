// Codex app-server processes: an isolated home, the switches that keep Codex to plain
// generation, a small JSON-RPC client, the login check and model discovery. Facts and
// the Codex version they were checked on are in docs/dev/codex-backend.md.
import {lstat, mkdtemp, readFile, rename, rm, symlink, writeFile} from "node:fs/promises";
import {existsSync} from "node:fs";
import {homedir, tmpdir} from "node:os";
import {join} from "node:path";
import {getBuiltinModels} from "@earendil-works/pi-ai/providers/all";
import {api, defaultUrl, providerId, type ModelLimit} from "../../shared/protocol.ts";
import {loadSettings} from "../../shared/settings.ts";
import type {BackendHealth, BackendModel} from "../backend.ts";
import {Limits} from "../limits.ts";
import {spawnGroup, type Spawned} from "../spawn.ts";

export const backendName = "Codex";

// Codex brings its own tools, instructions and integrations. None of them may act on C or
// reach the model: only Pi's system prompt, Pi's history and Pi's tools do. The personal
// configuration (config.toml, AGENTS.md, skills, hooks, MCP servers, notify) stays out
// because each process gets an empty CODEX_HOME.
export const isolation = [
  ...["shell_tool", "unified_exec", "view_image", "multi_agent", "goals", "apps", "plugins", "hooks", "skill_search",
    "tool_suggest", "image_generation", "computer_use", "browser_use", "memories", "shell_snapshot",
    "workspace_dependencies", "code_mode_host"].flatMap(feature => ["--disable", feature]),
  ...["web_search=\"disabled\"", "include_permissions_instructions=false", "include_environment_context=false",
    "include_apps_instructions=false", "skills.include_instructions=false", "project_doc_max_bytes=0"].flatMap(value => ["-c", value]),
];

// The user's own Codex home, where `codex login` keeps the credentials.
export const userHome = (env: NodeJS.ProcessEnv = process.env) => env.CODEX_HOME || join(homedir(), ".codex");
const credentials = (env?: NodeJS.ProcessEnv) => join(userHome(env), "auth.json");

export class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

type Handlers = {
  notification?(method: string, params: any): void;
  // A request from Codex, such as a call of one of Pi's tools. Unanswered requests may wait
  // as long as they like.
  request?(id: number | string, method: string, params: any): void;
};

// Every Codex process alive, including those still starting, so stopping the server
// leaves none behind and no home with Codex's databases.
const alive = new Set<CodexProcess>();
export async function stopAllCodex() { await Promise.all([...alive].map(codex => codex.stop())); }

// One app-server process over stdio, one JSON object per line.
export class CodexProcess {
  private next = 1;
  private waiting = new Map<number, {resolve(value: any): void; reject(error: unknown): void}>();
  private handlers: Handlers = {};
  private ended?: Error;
  readonly exited: Promise<void>;

  private constructor(readonly proc: Spawned, readonly home: string) {
    alive.add(this);
    this.exited = this.read();
  }

  // home is a fresh private directory that holds a link to the user's credentials, and
  // Codex's own state databases. It is removed when the process ends.
  static async start(catalog?: string) {
    const home = await mkdtemp(join(tmpdir(), "a-tether-codex-"));
    let codex: CodexProcess | undefined;
    try {
      const auth = credentials();
      if (!existsSync(auth)) throw new Error("Codex is not logged in: no auth.json in " + userHome());
      // A link, not a copy: a token Codex refreshes is written back to the user's file,
      // so the user's own Codex keeps working.
      await symlink(auth, join(home, "auth.json"));
      const env: NodeJS.ProcessEnv = {...process.env, CODEX_HOME: home, CODEX_SQLITE_HOME: home, RUST_LOG: "error"};
      // An API key in C's environment would bypass the subscription the user logged in with.
      for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "A_TETHER_TOKEN"]) delete env[name];
      const args = ["app-server", ...isolation, ...(catalog ? ["-c", "model_catalog_json=" + JSON.stringify(catalog)] : [])];
      codex = new CodexProcess(spawnGroup(loadSettings().server.codex, args, {cwd: home, env}), home);
      await codex.request("initialize", {clientInfo: {name: "a-tether", version: "1"}, capabilities: {experimentalApi: true, requestAttestation: false}});
      codex.notify("initialized");
      return codex;
    } catch (error) {
      // A Codex that will not initialize keeps running on its open stdin: end it.
      if (codex) await codex.stop();
      await rm(home, {recursive: true, force: true});
      throw error;
    }
  }

  get pid() { return this.proc.child.pid; }
  get alive() { return !this.ended; }
  stderr() { return this.proc.stderr(); }
  on(handlers: Handlers) { this.handlers = handlers; }

  request(method: string, params?: unknown, timeoutMs = 30_000): Promise<any> {
    if (this.ended) return Promise.reject(this.ended);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`Codex did not answer ${method} within ${timeoutMs / 1000}s`));
      }, timeoutMs).unref();
      this.waiting.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.send({id, method, params});
    });
  }
  notify(method: string, params?: unknown) { this.send({method, ...(params === undefined ? {} : {params})}); }
  respond(id: number | string, result: unknown) { this.send({id, result}); }
  refuse(id: number | string, message: string) { this.send({id, error: {code: -32601, message}}); }

  // Ends the process group and removes the home with Codex's databases.
  async stop() {
    this.proc.stop();
    await this.exited;
  }

  private send(message: unknown) {
    if (!this.ended) this.proc.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private async read() {
    try {
      for await (const line of this.proc.lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; } // non-JSON noise on stdout
        if (message.id !== undefined && message.method === undefined) {
          const waiter = this.waiting.get(message.id);
          this.waiting.delete(message.id);
          if (message.error) waiter?.reject(new RpcError(message.error.code, String(message.error.message ?? "Codex error")));
          else waiter?.resolve(message.result);
        } else if (message.method && message.id !== undefined) this.handlers.request?.(message.id, message.method, message.params);
        else if (message.method) this.handlers.notification?.(message.method, message.params);
      }
      await this.proc.closed;
    } catch {}
    this.ended = new Error(["Codex process ended", this.proc.stderr()].filter(Boolean).join("; "));
    for (const waiter of this.waiting.values()) waiter.reject(this.ended);
    this.waiting.clear();
    this.proc.stop();
    await this.proc.closed.catch(() => {});
    await rm(this.home, {recursive: true, force: true});
    alive.delete(this);
  }
}

// `codex login status` against the user's own home: fast and offline.
export async function getCodexStatus(signal?: AbortSignal): Promise<BackendHealth> {
  const env = {...process.env};
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]) delete env[name];
  let proc: Spawned;
  try { proc = spawnGroup(loadSettings().server.codex, ["login", "status"], {env}); }
  catch (error) { return {available: false, loggedIn: false, diagnostic: false, detail: (error as Error).message}; }
  const deadline = AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]);
  const stop = () => proc.stop();
  deadline.addEventListener("abort", stop, {once: true});
  let output = "";
  try {
    proc.child.stdin.end();
    const reading = (async () => { for await (const line of proc.lines) output = (output + line + "\n").slice(-4096); })();
    const [code] = await Promise.all([proc.closed, reading]);
    signal?.throwIfAborted();
    if (deadline.aborted) return {available: true, loggedIn: false, diagnostic: true, detail: "codex login status timed out after 20s"};
    const text = (output + proc.stderr()).trim();
    if (code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) {
      // Credentials in the system keychain cannot be shared with the isolated home.
      if (!existsSync(credentials())) return {available: true, loggedIn: false, diagnostic: false,
        detail: "Codex keeps its login outside auth.json (keyring); A-tether needs ~/.codex/auth.json"};
      return {available: true, loggedIn: true, diagnostic: false};
    }
    if (/not logged in/i.test(text)) return {available: true, loggedIn: false, diagnostic: false};
    return {available: true, loggedIn: false, diagnostic: true, detail: ["codex login status: exit " + code, text].filter(Boolean).join("; ")};
  } catch (error) {
    signal?.throwIfAborted();
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return {available: !missing, loggedIn: false, diagnostic: !missing, detail: (error as Error).message};
  } finally {
    deadline.removeEventListener("abort", stop);
    proc.stop();
    await proc.closed.catch(() => {});
    proc.lines.close();
  }
}

// Codex's usage limits. They cover the account: Codex reports no per-model limit here.
export const codexLimits = new Limits();
// The limit a Codex rate-limit snapshot shows: {} when there is none, undefined when the
// snapshot cannot tell. The plan is used up when a window is full or Codex says ordinary
// use is not allowed; then paid credits decide, if C may use them (server.allowUsageCredits).
// Unlimited credits are not billed. Updates are sparse: a window left out (null) is
// unchanged, so only a snapshot with both windows, or a read, can say nothing is full.
export function codexLimit(snapshot: any, allowUsageCredits: boolean, ordinaryUsageAllowed?: unknown): {limit?: ModelLimit} | undefined {
  const windows = [snapshot?.primary, snapshot?.secondary].filter((w: any) => typeof w?.usedPercent === "number");
  const full = windows.filter((w: any) => w.usedPercent >= 100);
  if (!full.length && ordinaryUsageAllowed !== false) return ordinaryUsageAllowed === true || windows.length === 2 ? {} : undefined;
  const credits = snapshot?.credits;
  if (credits?.unlimited || credits?.hasCredits && allowUsageCredits) return {};
  const resets = (full.length ? full : windows).map((w: any) => w.resetsAt).filter((t: unknown) => typeof t === "number");
  return {limit: {reason: credits?.hasCredits ? "credits" : "quota", ...(resets.length ? {until: Math.max(...resets) * 1000} : {})}};
}

// The account's limits, read with a short-lived Codex that starts from the discovered
// catalog: about a second. undefined when Codex does not say.
export async function readCodexLimits(catalog: string) {
  const codex = await CodexProcess.start(catalog);
  try {
    const read = await codex.request("account/rateLimits/read", {excludeResetCreditDetails: true}, 20_000);
    return codexLimit(read?.rateLimits, loadSettings().server.allowUsageCredits, read?.ordinaryUsageAllowed);
  } finally { await codex.stop(); }
}

// What turns need to know about a model beyond its public entry.
// effort is the model's default level, sent when Pi asks for none: Codex keeps a turn's
// level for the turns after it.
export type CodexModelInfo = {efforts: string[]; effort?: string};
export type Discovery = {models: BackendModel[]; info: Map<string, CodexModelInfo>; catalog: string};

// Discovery starts a Codex with no catalog, which downloads the model catalog into its
// home. The catalog is kept with every model's tool_mode set to "direct": Codex
// otherwise gives the model one `exec` tool that runs JavaScript on C (code mode).
// Turn processes start from this file and skip the download.
export async function discoverCodexModels(directory: string, signal?: AbortSignal): Promise<Discovery> {
  signal?.throwIfAborted();
  const codex = await CodexProcess.start();
  const abort = () => void codex.stop();
  signal?.addEventListener("abort", abort, {once: true});
  try {
    const listed: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await codex.request("model/list", {cursor, includeHidden: false}, 60_000);
      listed.push(...(page?.data ?? []));
      cursor = page?.nextCursor ?? undefined;
    } while (cursor);
    const file = join(codex.home, "models_cache.json");
    await lstat(file).catch(() => { throw new Error("Codex wrote no model catalog"); });
    const cached = JSON.parse(await readFile(file, "utf8"));
    const rows: any[] = Array.isArray(cached?.models) ? cached.models : [];
    for (const row of rows) row.tool_mode = "direct";
    // A process starting now may be reading the file: replace it whole.
    const catalog = join(directory, "models.json");
    await writeFile(catalog + ".tmp", JSON.stringify({models: rows}), {mode: 0o600});
    await rename(catalog + ".tmp", catalog);
    const info = new Map<string, CodexModelInfo>();
    const entries = listed.filter(m => typeof m?.id === "string" && typeof m?.model === "string" && !m.hidden).map(m => {
      const row = rows.find(r => r?.slug === m.model);
      const known = getBuiltinModels("openai").find(b => b.id === m.model);
      const efforts = (m.supportedReasoningEfforts ?? []).map((e: any) => e?.reasoningEffort).filter((e: unknown) => typeof e === "string");
      info.set(m.model, {efforts, ...(typeof m.defaultReasoningEffort === "string" ? {effort: m.defaultReasoningEffort} : {})});
      const input = (m.inputModalities ?? ["text"]).filter((x: string) => x === "text" || x === "image");
      return {model: {id: m.id, route: m.model, backend: backendName, name: String(m.displayName ?? m.id), api, provider: providerId,
        baseUrl: defaultUrl, cost: known?.cost ?? {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, reasoning: efforts.length > 0,
        contextWindow: Number.isInteger(row?.context_window) ? row.context_window : known?.contextWindow ?? 272000,
        maxTokens: known?.maxTokens ?? 128000, input: input.length ? input : ["text"]} as BackendModel, first: m.isDefault === true};
    });
    if (!entries.length) throw new Error("Codex listed no models");
    // Codex's default model first: it is C's recommendation when Claude Code is absent.
    const models = [...entries.filter(e => e.first), ...entries.filter(e => !e.first)].map(e => e.model);
    return {models, info, catalog};
  } finally {
    signal?.removeEventListener("abort", abort);
    await codex.stop();
  }
}
