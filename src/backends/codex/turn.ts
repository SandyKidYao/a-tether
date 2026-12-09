// One Pi request on Codex: one model call. It starts or continues the conversation's
// live process and ends at the call's rawResponse/completed, which arrives with every
// tool call of the reply and before Codex hands the first one to C.
import {calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext, type UserMessage} from "@earendil-works/pi-ai";
import {loadSettings} from "../../shared/settings.ts";
import type {Lease} from "../backend.ts";
import {messageKey, normalizeMessages} from "../history.ts";
import {admit} from "../pool.ts";
import {LiveCodex, reuse, type DynamicTool, type End, type Input, type Segment} from "./live.ts";
import {codexLimit, codexLimits, type CodexModelInfo} from "./process.ts";
import {historyItems, userInput} from "./transcript.ts";

const instructions = "You are the assistant in a Pi conversation. Pi runs on computer A, executes the tools you call there and returns their results. " +
  "For paths, the working directory and the platform, follow Pi's instructions, such as its <cwd>.";

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
// Pi's levels by name, minimal as low. A level the model lacks becomes the highest one
// it has below it, or its lowest.
export function codexEffort(reasoning: string | undefined, supported: string[]) {
  if (!reasoning) return undefined;
  const wanted = reasoning === "minimal" ? "low" : reasoning;
  if (!supported.length || supported.includes(wanted)) return wanted;
  const rank = efforts.indexOf(wanted);
  const known = supported.filter(e => efforts.includes(e)).sort((a, b) => efforts.indexOf(a) - efforts.indexOf(b));
  return known.filter(e => efforts.indexOf(e) <= rank).at(-1) ?? known[0];
}

// The model output items Codex produces for its own tools. Any of them means Codex acted
// on its own, which the isolation switches should rule out.
const ownTools: Record<string, string> = {custom_tool_call: "code mode", local_shell_call: "shell", web_search_call: "web search",
  image_generation_call: "image generation", tool_search_call: "tool search", mcp_call: "MCP"};

export function streamCodex(model: Model<string>, context: TranscriptContext, options: SimpleStreamOptions, route: string,
    discovery: () => {info: Map<string, CodexModelInfo>; catalog: string}, onLease?: (lease: Lease) => void) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {role: "assistant", api: model.api, provider: model.provider, model: model.id,
    timestamp: Date.now(), content: [], stopReason: "pending",
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}};
  async function generate() {
    const {allowUsageCredits} = loadSettings().server;
    const {info, catalog} = discovery();
    const tools = getCurrentTools(context.messages);
    const reserved = new Set(tools.map(tool => tool.name));
    function transportName(name: string, index: number) {
      if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name;
      let replacement = "tool_" + index;
      while (reserved.has(replacement)) replacement += "_";
      reserved.add(replacement);
      return replacement;
    }
    const catalogTools: DynamicTool[] = tools.map((tool, index) => ({type: "function", name: transportName(tool.name, index),
      description: tool.description, inputSchema: tool.parameters}));
    const codexNames = new Map(tools.map((tool, i) => [tool.name, catalogTools[i].name]));
    const piNames = new Map(catalogTools.map((tool, i) => [tool.name, tools[i].name]));
    const conversation = normalizeMessages(context.messages);
    const keys = conversation.map(messageKey);
    const spec = {command: loadSettings().server.codex, route, model: model.id, system: getCurrentSystemPrompt(context.messages) + "\n\n" + instructions, tools: catalogTools, catalog};
    // Codex keeps a turn's level for the turns after it, so no level means the model's default.
    const effort = codexEffort(options.reasoning, info.get(route)?.efforts ?? []) ?? info.get(route)?.effort;
    options.signal?.throwIfAborted();
    const lease = reuse(spec, keys, conversation, effort);
    const history = lease?.live.consumed.length ?? conversation.length;
    const pooled = lease ? true : admit();
    const live = lease?.live ?? await LiveCodex.start(spec, pooled);
    let input: Input;
    if (lease) input = lease.input;
    else {
      // The trailing user messages start the turn; everything before them is injected.
      let cut = conversation.length;
      while (cut > 0 && conversation[cut - 1].role === "user") cut--;
      input = {kind: "turn", items: historyItems(conversation.slice(0, cut), route, name => codexNames.get(name) ?? name),
        input: userInput(conversation.slice(cut) as UserMessage[]), effort};
    }
    onLease?.({pid: live.pid, history,
      how: lease ? "reused" : !pooled ? "oneshot" : conversation.length > 1 ? "rebuilt" : "started",
      ...(lease ? {added: input.kind === "results" ? {results: input.results.size} : {messages: conversation.length - history}} : {})});
    live.holding = keys.length;
    stream.push({type: "start", partial: message});
    try { await live.run(input, translate(live), options.signal); }
    catch (error) {
      const reason = options.signal?.aborted ? options.signal.reason : undefined;
      live.kill(error, reason === "lost" ? "lost" : reason === "cancelled" ? "cancelled" : "failed");
      throw error;
    }
    live.pendingNames = message.content.flatMap(b => b.type === "toolCall" ? [b.name] : []);
    live.release([...keys, messageKey(message)]);

    function translate(live: LiveCodex): Segment {
      let diverged = false;
      // Content blocks by the Codex item they stream from.
      const blocks = new Map<string, number>();
      const calls = () => message.content.flatMap(b => b.type === "toolCall" ? [b.id] : []);
      const ours = (params: any) => params?.turnId === undefined || params.turnId === live.turnId;
      function open(itemId: string, kind: "text" | "thinking") {
        let i = blocks.get(itemId);
        if (i !== undefined) return i;
        i = message.content.length;
        blocks.set(itemId, i);
        if (kind === "text") {
          message.content.push({type: "text", text: ""});
          stream.push({type: "text_start", contentIndex: i, partial: message});
        } else {
          message.content.push({type: "thinking", thinking: ""});
          stream.push({type: "thinking_start", contentIndex: i, partial: message});
        }
        return i;
      }
      function delta(i: number, text: string) {
        const b = message.content[i];
        if (b.type === "text") { b.text += text; stream.push({type: "text_delta", delta: text, contentIndex: i, partial: message}); }
        if (b.type === "thinking") { b.thinking += text; stream.push({type: "thinking_delta", delta: text, contentIndex: i, partial: message}); }
      }
      // The final item of a block: its whole text, which may add what the deltas missed.
      function close(itemId: string, kind: "text" | "thinking", text: string, signature?: string) {
        const i = open(itemId, kind);
        const b = message.content[i];
        const sofar = b.type === "text" ? b.text : b.type === "thinking" ? b.thinking : "";
        if (text.startsWith(sofar) && text.length > sofar.length) delta(i, text.slice(sofar.length));
        if (b.type === "text") stream.push({type: "text_end", content: b.text, contentIndex: i, partial: message});
        if (b.type === "thinking") {
          b.thinkingSignature = signature;
          stream.push({type: "thinking_end", content: b.thinking, contentIndex: i, partial: message});
        }
        blocks.delete(itemId);
      }
      function usage(u: any) {
        const cached = u?.cachedInputTokens ?? 0;
        Object.assign(message.usage, {input: Math.max(0, (u?.inputTokens ?? 0) - cached), output: u?.outputTokens ?? 0,
          cacheRead: cached, cacheWrite: u?.cacheWriteInputTokens ?? 0});
        const {input, output, cacheRead, cacheWrite} = message.usage;
        message.usage.totalTokens = input + output + cacheRead + cacheWrite;
        calculateCost(model, message.usage);
      }
      function finish(turnOver: boolean): End {
        for (const [itemId, i] of blocks) {
          const b = message.content[i];
          close(itemId, b.type === "thinking" ? "thinking" : "text", b.type === "text" ? b.text : b.type === "thinking" ? b.thinking : "");
        }
        const ids = calls();
        message.stopReason = ids.length ? "toolUse" : "stop";
        if (ids.length && !turnOver) return {state: "awaitingTools", pending: ids};
        if (ids.length) diverged = true;
        return turnOver ? {state: "idle"} : {state: "finishing"};
      }
      return {
        get diverged() { return diverged; },
        onNotification(method, params) {
          if (method === "item/agentMessage/delta" && ours(params) && typeof params.delta === "string") {
            delta(open(params.itemId, "text"), params.delta);
          } else if (method === "item/reasoning/summaryTextDelta" && ours(params) && typeof params.delta === "string") {
            delta(open(params.itemId, "thinking"), params.delta);
          } else if (method === "item/reasoning/summaryPartAdded" && ours(params)) {
            const i = blocks.get(params.itemId);
            const b = i === undefined ? undefined : message.content[i];
            if (b?.type === "thinking" && b.thinking) delta(i!, "\n\n");
          } else if (method === "rawResponseItem/completed" && ours(params)) {
            const item = params.item ?? {};
            if (ownTools[item.type]) throw new Error(`Codex used ${ownTools[item.type]} (${item.type}${item.name ? " " + item.name : ""}); A-tether runs no tools on C`);
            if (item.type === "message" && item.role === "assistant") {
              const text = (item.content ?? []).flatMap((c: any) => c?.type === "output_text" ? [c.text] : []).join("");
              close(item.id ?? "message", "text", text);
            } else if (item.type === "reasoning") {
              const summary = (item.summary ?? []).flatMap((s: any) => s?.type === "summary_text" ? [s.text] : []).join("\n\n");
              const {internal_chat_message_metadata_passthrough: _, ...kept} = item;
              close(item.id ?? "reasoning", "thinking", summary, JSON.stringify(kept));
            } else if (item.type === "function_call") {
              if (typeof item.call_id !== "string" || typeof item.name !== "string") throw new Error("Invalid tool call");
              // Codex answers a name it does not list by itself and carries on.
              if (!piNames.has(item.name)) diverged = true;
              let args: unknown = {};
              try { args = JSON.parse(item.arguments || "{}"); } catch {}
              const toolCall = {type: "toolCall" as const, id: item.call_id, name: piNames.get(item.name) ?? item.name,
                arguments: args && typeof args === "object" && !Array.isArray(args) ? args as any : {}};
              const i = message.content.push(toolCall) - 1;
              stream.push({type: "toolcall_start", contentIndex: i, partial: message});
              stream.push({type: "toolcall_end", contentIndex: i, toolCall, partial: message});
            }
          } else if (method === "rawResponse/completed" && ours(params)) {
            message.responseId = params.responseId ?? message.responseId;
            if (params.usage) usage(params.usage);
            return finish(false);
          } else if (method === "turn/completed" && (params?.turn?.id === undefined || params.turn.id === live.turnId)) {
            const turn = params?.turn;
            if (turn?.status !== "completed") throw new Error(describe(turn?.error) || "Codex turn " + (turn?.status ?? "failed"));
            return finish(true);
          } else if (method === "error" && params?.willRetry !== true && ours(params)) {
            throw new Error(describe(params?.error) || "Codex error");
          } else if (method === "account/rateLimits/updated") {
            const seen = codexLimit(params?.rateLimits, allowUsageCredits);
            // Another bucket (limitId), such as a model's own, does not speak for the account.
            if (seen && [undefined, null, "codex"].includes(params?.rateLimits?.limitId)) codexLimits.set(seen.limit);
            if (seen?.limit?.reason === "credits") throw new Error("Codex billing limit: the plan's limit is used up and further use draws on credits");
          }
          return undefined;
        },
      };
    }
  }
  void generate().then(() => {
    codexLimits.set(undefined); // a model call went through: the account is not limited
    stream.push({type: "done", reason: message.stopReason as "toolUse" | "stop", message});
  }).catch(error => {
    const reason = options.signal?.aborted ? "aborted" : "error";
    message.stopReason = reason;
    message.errorMessage = error instanceof Error ? error.message : "Codex request failed";
    // Used up with no snapshot to say until when: C reads the limits again soon (./index.ts).
    if (/usageLimitExceeded/.test(message.errorMessage) && !codexLimits.of(route)) codexLimits.set({reason: "quota"});
    stream.push({type: "error", reason, error: message});
  }).finally(() => stream.end());
  return stream;
}

// A Codex turn error as one diagnostic line: its message and Codex's error kind.
function describe(error: any) {
  if (!error) return "";
  const info = error.codexErrorInfo;
  const kind = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : "";
  return [error.message, kind ? `[${kind}]` : "", error.additionalDetails].filter(Boolean).join(" ");
}
