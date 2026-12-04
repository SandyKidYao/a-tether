// A-tether for DeepSeek Harness: the "a-tether" model route, the link to C kept alive
// while DSH runs, the /a-tether-status and /a-tether-login commands, and the two routes
// the browser half (client.ts) reads and writes through.
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveImageAttachmentAccess, type LlmConfigurableProvider } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { link, type Link } from "../../client/link.ts";
import { diagnose } from "../../client/doctor.ts";
import { loadSettings, saveClient, SettingsError } from "../../shared/settings.ts";
import { ATetherAdapter, type AttachmentStore } from "./adapter.ts";
import { provider } from "./translate.ts";

export const name = "a-tether";
export const inject = ["llm"];

// The one setting kept in DSH's profile. Its presence also gives the plugin its row on
// DSH's Models page, where the browser half puts the token and address form.
export const Config = z.object({
  statusBadge: z.boolean().default(true).description("在模型选择器里，模型名旁显示到 C 的链路状态").volatile(),
});
type Config = {statusBadge: {get(): boolean}};

// The few DSH services used here, by duck type: their packages are DSH's.
type Commands = {register(definition: {name: string; description: string; recordInput?: boolean; input?: {hint: string};
  handler(invocation: {rawInput: string; signal?: AbortSignal}): Promise<{kind: "success"; text?: string} | {kind: "error"; text: string}>}): () => void};
type WebServer = {register(route: {kind: "exact"; path: string; handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>}): () => void};
type Connection = {requestRejection(request: {readonly headers: IncomingMessage["headers"]}): 401 | 403 | undefined};
type Directory = (() => void) & {replace(entries: readonly LlmConfigurableProvider[]): void};
export type Context = {
  llm: {registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): Directory; registerAdapter(providers: string[], adapter: unknown): unknown};
  effect(setup: () => () => void | Promise<void>): void;
  inject(names: string[], apply: (ctx: Context & {commands: Commands; webServer: WebServer; connection: Connection}) => void): void;
  emit(event: string, ...args: unknown[]): void;
  get(name: string): any;
  fiber?: {entry?: {options: {id?: string}}};
};

export const statusPath = "/a-tether/status";
// Plugin instances running in this process. DSH reloads a plugin by starting the new
// instance while the old one is still being disposed.
let live = 0;
export const settingsPath = "/a-tether/settings";

// Why the link does not work, with what to do about it, for the Models page.
export function problemOf(state: Pick<Link, "state" | "detail">): string | undefined {
  switch (state.state) {
    case "token": return "令牌未配置或与 C 不一致。在 C 上运行 npx -y @a-tether/server token 查看令牌，填在下面。";
    case "down": return `无法连接 C（${urlOf()}）。请检查端口转发（如 SSH 隧道）和 C 端服务，地址不对时在下面改。`;
    case "version": return state.detail || "A 和 C 的 A-tether 版本不一致。";
    case "login": return "C 上的 Claude Code 和 Codex 都没有登录。";
    case "error": return state.detail || "C 返回了错误。";
    default: return undefined;
  }
}
function urlOf() { try { return loadSettings().client.url; } catch { return "client.url"; } }

// What the browser half shows. Never the token itself.
export function statusOf(state: Pick<Link, "state" | "rtt" | "detail" | "text">) {
  let configured = false, url = "", settingsError: string | undefined;
  try { const s = loadSettings(); configured = !!s.token; url = s.client.url; }
  catch (error) { settingsError = (error as Error).message; }
  return {state: state.state, rtt: state.rtt ?? null, text: state.text(), problem: settingsError ?? problemOf(state) ?? null, configured, url};
}

// `/a-tether-login <token> [url]`: either part alone works, the token is recognized by
// not being a URL.
export function parseLogin(raw: string): {token?: string; url?: string} {
  const change: {token?: string; url?: string} = {};
  for (const word of raw.trim().split(/\s+/).filter(Boolean)) {
    if (/^https?:\/\//i.test(word)) change.url = word; else change.token = word;
  }
  return change;
}

async function save(change: {token?: string; url?: string}) {
  saveClient(change);
  // At once, so the answer says whether it works now.
  await link.ping();
  return link.state;
}

export function apply(ctx: Context, config: Config) {
  const adapter = new ATetherAdapter({
    link,
    badge: () => config.statusBadge.get(),
    attachments: () => ctx.get("attachments") as AttachmentStore | undefined,
    imageAccess: (store, ref) => resolveImageAttachmentAccess(store as never, hostPath => ctx.get("fs")?.processPathFromHostPath(hostPath), ref),
  });
  const entry = (error?: string): LlmConfigurableProvider => ({provider, displayName: "A-tether",
    settingsNs: ctx.fiber?.entry?.options.id ?? name, settingsPath: [], declared: false, ...(error ? {error} : {})});
  const directory = ctx.llm.registerConfigurableProviders([entry()]);
  ctx.llm.registerAdapter([provider], adapter);

  // The link runs while the plugin does. Its state shows on the Models page and beside
  // the models in the picker; when C first answers, its models appear (S2).
  ctx.effect(() => {
    let shown: string | undefined, state = link.state;
    const changed = () => {
      const problem = problemOf(link);
      if (problem !== shown) directory.replace([entry(shown = problem)]);
      const up = link.state === "ok" || link.state === "unstable";
      // C answers but its models never came: ask again with each ping until they do.
      if (up && !adapter.models.length) void adapter.refresh().then(models => { if (models.length) ctx.emit("llm/models-updated", provider); });
      if (link.state === state) return;
      const came = link.state === "ok" || link.state === "unstable";
      state = link.state;
      if (came && !adapter.models.length) void adapter.refresh().then(() => ctx.emit("llm/models-updated", provider));
      else ctx.emit("llm/models-updated", provider);
    };
    const off = link.onChange(changed);
    live++;
    link.start();
    return async () => {
      off();
      live--;
      link.stop();
      // DSH disposes plugins on quit and on reload alike. On a reload the new instance
      // is already running, started before this goodbye or during it. The goodbye stops
      // the shared link's pings: start them again, and ping at once so C sees this A back.
      await link.bye();
      if (live > 0) {
        link.start();
        link.stop();
        void link.ping();
      }
    };
  });

  ctx.inject(["commands"], c => {
    c.effect(() => c.commands.register({
      name: "a-tether-status",
      description: "检查 C 上 Claude Code、Codex 的登录状态，并测量到 C 的链路",
      handler: async ({signal}) => {
        try {
          const report = await diagnose(signal);
          return report.ok ? {kind: "success", text: report.lines.join("\n")} : {kind: "error", text: report.lines.join("\n")};
        } catch (error) { return {kind: "error", text: (error as Error).message}; }
      },
    }));
    c.effect(() => c.commands.register({
      name: "a-tether-login",
      description: "保存 A-tether 令牌和 C 的地址（存在 ~/.a-tether/settings.json）",
      input: {hint: "<令牌> [http://127.0.0.1:7310]"},
      // The token stays out of the session log.
      recordInput: false,
      handler: async ({rawInput}) => {
        const change = parseLogin(rawInput);
        if (!change.token && !change.url) return {kind: "error", text: "用法：/a-tether-login <令牌> [C 的地址，如 http://127.0.0.1:7310]\n令牌在 C 上运行 npx -y @a-tether/server token 查看。"};
        try { await save(change); }
        catch (error) { return {kind: "error", text: (error as Error).message}; }
        const saved = [change.token ? "令牌" : "", change.url ? "地址" : ""].filter(Boolean).join("和");
        const problem = problemOf(link);
        return problem ? {kind: "error", text: `已保存${saved}，但链路还不通：${problem}`} : {kind: "success", text: `已保存${saved}。${link.text()}`};
      },
    }));
  });

  ctx.inject(["webServer", "connection"], c => {
    // DSH's own browser session and Host/Origin checks guard both routes.
    const refused = (req: IncomingMessage, res: ServerResponse) => {
      const rejection = c.connection.requestRejection(req);
      if (rejection === undefined) return false;
      res.statusCode = rejection;
      res.end();
      return true;
    };
    const json = (res: ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"}).end(JSON.stringify(body));
    };
    c.effect(() => c.webServer.register({kind: "exact", path: statusPath, handler: (req, res) => {
      if (refused(req, res)) return;
      if (req.method !== "GET") return json(res, 405, {error: "GET only"});
      json(res, 200, statusOf(link));
    }}));
    c.effect(() => c.webServer.register({kind: "exact", path: settingsPath, handler: async (req, res) => {
      if (refused(req, res)) return;
      if (req.method !== "POST") return json(res, 405, {error: "POST only"});
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, {error: "需要 JSON"});
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 16 * 1024) return json(res, 413, {error: "请求过大"}); }
      let body: {token?: unknown; url?: unknown};
      try { body = JSON.parse(raw); } catch { return json(res, 400, {error: "不是合法的 JSON"}); }
      const change = {
        ...(typeof body?.token === "string" && body.token.trim() ? {token: body.token.trim()} : {}),
        ...(typeof body?.url === "string" && body.url.trim() ? {url: body.url.trim()} : {}),
      };
      try { await save(change); }
      catch (error) { return json(res, 400, {error: error instanceof SettingsError ? error.message : (error as Error).message}); }
      json(res, 200, statusOf(link));
    }}));
  });
}
