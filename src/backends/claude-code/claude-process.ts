import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {getBuiltinModels} from "@earendil-works/pi-ai/providers/all";
import {api, providerId, defaultUrl} from "../../shared/protocol.ts";
import {loadSettings} from "../../shared/settings.ts";
import {spawnGroup} from "../spawn.ts";

export const isolated = ["-p", "--tools", "", "--setting-sources", "", "--strict-mcp-config",
  "--settings", JSON.stringify({disableAllHooks:true}), "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "dontAsk"];
export const streaming = ["--verbose", "--input-format", "stream-json", "--output-format", "stream-json"];

// Turns run with --setting-sources "", so Claude Code ignores the env block of its own
// settings.json, while `claude auth status` reads it. A login token kept there must
// reach every invocation, or status reports logged in and each turn fails.
function settingsToken(env:NodeJS.ProcessEnv) {
  try {
    const file = join(env.CLAUDE_CONFIG_DIR || join(homedir(),".claude"),"settings.json");
    const token = JSON.parse(readFileSync(file,"utf8"))?.env?.CLAUDE_CODE_OAUTH_TOKEN;
    return typeof token === "string" && token ? token : undefined;
  } catch { return undefined; }
}

// Starts the configured CLI in its own process group with an isolated environment.
export function spawnClaude(args:string[], options:{cwd?: string; env?: NodeJS.ProcessEnv}) {
  const env = {...process.env, ...options.env};
  const command = loadSettings().server.claude;
  delete env.ANTHROPIC_API_KEY;
  delete env.A_TETHER_TOKEN; // a leftover 0.1.0 variable must not reach Claude either
  if (env.ANTHROPIC_BASE_URL || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_FOUNDRY_API_KEY ||
      ["CLAUDE_CODE_USE_BEDROCK","CLAUDE_CODE_USE_VERTEX","CLAUDE_CODE_USE_FOUNDRY"].some(k=>env[k] && !["false","0"].includes(env[k]!))) {
    throw new Error("Conflicting backend configuration");
  }
  const oauth = env.CLAUDE_CODE_OAUTH_TOKEN || settingsToken(env);
  if (oauth) env.CLAUDE_CODE_OAUTH_TOKEN = oauth;
  Object.assign(env,{ENABLE_TOOL_SEARCH:"false", CLAUDE_CODE_DISABLE_FILE_MENTIONS:"1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY:"1", CLAUDE_CODE_DISABLE_CLAUDE_MDS:"1", DISABLE_AUTOUPDATER:"1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1", DISABLE_TELEMETRY:"1"});
  return spawnGroup(command,args,{cwd:options.cwd,env});
}

type ProcessOptions = {signal?: AbortSignal; cwd?: string; env?: NodeJS.ProcessEnv; input?: string; onLine(line:string):void};
// One-shot invocation: write the whole input, read every line, wait for exit.
export async function invoke(args:string[], options:ProcessOptions) {
  const {signal} = options;
  signal?.throwIfAborted();
  const {child, closed, stop, lines, stderr} = spawnClaude(args,options);
  signal?.addEventListener("abort",stop,{once:true});
  try {
    child.stdin.end(options.input);
    const output = (async () => { for await (const line of lines) options.onLine(line); })();
    const [code] = await Promise.all([closed,output]);
    signal?.throwIfAborted();
    return {code, stderr:stderr()};
  } finally {
    stop();
    await closed.catch(()=>{});
    lines.close();
    signal?.removeEventListener("abort",stop);
  }
}

function deadline(signal?:AbortSignal) {
  const timeout = AbortSignal.timeout(20000);
  return signal ? AbortSignal.any([signal,timeout]) : timeout;
}
export async function getClaudeStatus(env:NodeJS.ProcessEnv, signal?:AbortSignal) {
  let data = "";
  let result = {code:0, stderr:""};
  try {
    result = await invoke(["auth","status"],{env,signal:deadline(signal),onLine:line=>{data=(data+line).slice(-65536);}});
    const status = JSON.parse(data);
    const diagnostic = typeof status.loggedIn!=="boolean";
    return {available:true,loggedIn:status.loggedIn===true,diagnostic,
      detail:diagnostic ? "unexpected auth status output" : undefined};
  } catch (error) {
    signal?.throwIfAborted();
    const available = (error as NodeJS.ErrnoException).code !== "ENOENT";
    const reason = (error as Error)?.name === "TimeoutError" ? "claude auth status timed out after 20s"
      : error instanceof SyntaxError ? "claude auth status printed no JSON"
      : error instanceof Error ? error.message : String(error);
    const detail = [reason, result.code ? "exit "+result.code : "", result.stderr].filter(Boolean).join("; ");
    return {available,loggedIn:false,diagnostic:available,detail};
  }
}
export const backendName = "Claude Code";
export async function discoverClaudeModels(env:NodeJS.ProcessEnv, signal?:AbortSignal) {
  const request_id = randomUUID();
  const rows: Row[] = [];
  const input = JSON.stringify({type:"control_request",request_id,request:{subtype:"initialize"}})+"\n";
  const {code, stderr} = await invoke([...isolated,...streaming,"--mcp-config",'{"mcpServers":{}}'],{
    env,signal:deadline(signal),input,onLine(line) {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      const reply = event.response;
      if (event.type !== "control_response" || reply?.request_id !== request_id || reply.subtype !== "success") return;
      for (const row of reply.response.models) {
        if (typeof row.value === "string" && typeof row.displayName === "string") rows.push(row);
      }
    },
  });
  const models = catalog(rows);
  if (code || !models.length) throw new Error(["Model discovery failed", "exit "+code, stderr].filter(Boolean).join("; "));
  return models;
}
type Row = {value:string; resolvedModel?:string; displayName:string; supportsEffort?:boolean};
const resolvedId = (row:Row) => (row.resolvedModel || row.value).replace(/\[1m\]$/i,"");
// The CLI lists a "default" alias next to concrete models. Only concrete models are
// offered: the one the alias resolves to comes first, as C's recommended model, and the
// alias itself is listed under that ID only when no other row names it.
export function catalog(rows:Row[]) {
  const models = new Map<string,ReturnType<typeof modelEntry>>();
  const alias = rows.find(row=>row.value === "default");
  for (const row of rows) {
    if (row === alias) continue;
    const model = modelEntry(row);
    if (!models.has(model.id)) models.set(model.id,model);
  }
  const recommended = alias?.resolvedModel ? resolvedId(alias) : undefined;
  if (recommended && !models.has(recommended)) models.set(recommended,modelEntry(alias!));
  const list = [...models.values()];
  return recommended ? [...list.filter(m=>m.id===recommended),...list.filter(m=>m.id!==recommended)] : list;
}
function modelEntry(row:Row) {
  const resolved = resolvedId(row);
  const known = getBuiltinModels("anthropic").find(m=>m.id===resolved);
  return {id:resolved, route:row.value, backend:backendName, name:row.displayName, api, provider:providerId, baseUrl:defaultUrl,
    cost:known?.cost ?? {input:0,output:0,cacheRead:0,cacheWrite:0}, reasoning:row.supportsEffort ?? known?.reasoning ?? false,
    contextWindow:row.resolvedModel?.endsWith("[1m]") ? 1000000 : known?.contextWindow ?? 200000,
    maxTokens:known?.maxTokens ?? 64000, input:["text","image"] as ("text"|"image")[]};
}
