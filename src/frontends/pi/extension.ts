import { createProvider, createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type StreamFunction, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { api, defaultUrl, generationOptions, limitText, messages, providerId } from "../../shared/protocol.ts";
import { request } from "../../client/http.ts";
import { link } from "../../client/link.ts";
import { diagnose } from "../../client/doctor.ts";
import { runTurn, TurnError } from "../../client/turn.ts";
import { displayPath, loadSettings } from "../../shared/settings.ts";

export { encodeContext } from "../../client/turn.ts";

// The turn itself runs in client/turn.ts; this builds Pi's stream from C's events.
export const remoteStream: StreamFunction<string, SimpleStreamOptions> = (model, context, options) => {
  const stream = createAssistantMessageEventStream();
  const signal = options?.signal;
  const toolJson = new Map<number, string>();
  let partial: AssistantMessage = {
    role: "assistant", provider: providerId, api, model: model.id, content: [], timestamp: Date.now(), stopReason: "pending",
    usage: {input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
  };
  // Throws on an event Pi cannot apply; runTurn then fails the turn as malformed.
  const apply = (wire: unknown) => {
    const event = wire as Exclude<AssistantMessageEvent, {type: "done" | "error"}> & {contentIndex: number; [key: string]: any};
    const index = event.contentIndex;
    const block = partial.content[index];
    switch (event.type) {
      case "start": partial = event.partial; break;
      case "text_start":
      case "thinking_start":
      case "toolcall_start":
        partial.content[index] = event.block;
        break;
      case "text_delta": if (block.type === "text") block.text += event.delta; break;
      case "text_end": if (block.type === "text") block.text = event.content; break;
      case "thinking_delta": if (block.type === "thinking") block.thinking += event.delta; break;
      case "thinking_end":
        if (block.type === "thinking") {
          block.thinking = event.content;
          block.thinkingSignature = event.signature;
        }
        break;
      case "toolcall_delta": {
        const json = (toolJson.get(index) ?? "") + event.delta;
        toolJson.set(index, json);
        if (block.type === "toolCall") {
          try { block.arguments = JSON.parse(json); } catch { /* incomplete JSON */ }
        }
        break;
      }
      case "toolcall_end": partial.content[index] = event.toolCall; toolJson.delete(index); break;
      default: throw new Error(messages.malformed);
    }
    stream.push({...event, partial} as AssistantMessageEvent);
  };
  void runTurn(model.id, context, generationOptions(options), signal, apply).then(
    done => stream.push(done as unknown as AssistantMessageEvent),
    error => {
      const reason = error instanceof TurnError && error.aborted ? "aborted" : "error";
      partial = {...partial, stopReason: reason, errorMessage: error instanceof Error ? error.message : messages.interrupted};
      stream.push({type:"error", reason, error:partial});
    },
  ).finally(() => stream.end());
  return stream;
};

// C's models as Pi lists them. A model whose usage limit is reached on C says so after
// its name, as Pi's /model shows the name.
export async function listModels(options: Parameters<typeof request>[1]) {
  const models = await (await request("/v1/models", options)).json();
  if (!Array.isArray(models)) return [];
  return models.filter(m => m && typeof m === "object").map(({limit, ...model}) => {
    const text = limitText(limit);
    return text ? {...model, name: `${model.name ?? model.id}（${text}）`} : model;
  });
}

// Pi resolves --model from the models it already knows and refreshes them over the
// network only later, so the models C has now are registered up front. Without an
// answer from C within a few seconds, Pi's stored list and /model fill in.
async function currentModels(timeout = 3000) {
  try { return await listModels({timeout}); } catch { return []; }
}

export default async function extension(pi: ExtensionAPI) {
  const models = await currentModels();
  pi.registerProvider(createProvider({
    id: providerId, name: "A-tether", baseUrl: defaultUrl,
    // Always report the provider as configured so its models stay listed. A missing
    // or wrong token is explained when Pi starts and on each request instead.
    auth: {apiKey: {
      name: "A-tether token",
      async check() { return {type:"api_key", source:displayPath}; },
      async resolve() { return {auth:{apiKey:"a-tether"}, source:displayPath}; },
    }},
    models,
    fetchModels: ({signal}) => listModels({signal, timeout: 60_000}),
    api: {stream: remoteStream, streamSimple: remoteStream},
  }));
  // The link's state stays in Pi's footer: connected with its delay, unstable,
  // reconnecting, unreachable, or why C refuses.
  let unwatch: (() => void) | undefined;
  pi.on("session_start", (event, ctx) => {
    unwatch?.();
    const show = () => { if (ctx.hasUI) ctx.ui.setStatus(providerId, link.text()); };
    unwatch = link.onChange(show);
    link.start();
    show();
    if (event.reason !== "startup") return;
    try { if (!loadSettings().token) ctx.ui.notify(messages.token, "warning"); }
    catch (error) { ctx.ui.notify((error as Error).message, "error"); }
  });
  pi.on("session_shutdown", async event => {
    unwatch?.();
    unwatch = undefined;
    link.stop();
    // Only when Pi itself quits: a reload or a new session keeps the same Pi process.
    if (event.reason === "quit") await link.bye();
  });
  pi.registerCommand("a-tether-status", {
    description: "Check the model CLIs' login on C and measure the link to C",
    handler: async (_args, ctx) => {
      try {
        ctx.ui.notify("正在检查 C 并测量链路，弱网下可能要一分钟…", "info");
        const report = await diagnose(ctx.signal);
        ctx.ui.notify(report.lines.join("\n"), report.ok ? "info" : "error");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : messages.connection, "error"); }
    },
  });
}
