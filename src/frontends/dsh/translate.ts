// DeepSeek Harness requests as the Pi messages C reads, and C's events as DSH stream
// chunks. Pure: no DSH runtime, no network, so the tests can run it on any Node.
//
// C names its own replies by the digest of their JSON, and its backends reuse a
// process whose history the request continues. Both need C's reply back exactly as C
// sent it, so the reply's skeleton (everything but the text DSH keeps) travels in the
// DSH message's replay envelope and is filled in again on the next request.
import type { GenerateOptions, Message as DshMessage, ReplayEnvelope, StreamChunk, ToolSchema } from "@deepseek-ai/dsh-llm";
import type { AssistantMessage, ImageContent, Message as PiMessage, TextContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { Code } from "../../shared/protocol.ts";
import type { Done, WireEvent } from "../../client/turn.ts";

export const provider = "a-tether";
const replayKind = "a-tether";
const replayVersion = 1;

// Every GenerateOptions field and what becomes of it. A test reads the installed
// dsh-llm's declaration and fails on a field missing here, so a new field is a decision.
export const REQUEST_FIELD_DISPOSITION = Object.freeze({
  provider: "routing only; never sent",
  model: "the model C serves",
  reasoningEffort: "options.reasoning (low…max)",
  messages: "Pi messages",
  system: "the leading Pi system message, before the leading DSH system messages",
  tools: "toolsAdded of the leading Pi system message",
  toolHistory: "consumed by DSH; never sent",
  temperature: "not in the protocol's options; ignored",
  maxTokens: "options.maxTokens",
  stop: "not in the protocol's options; ignored",
  signal: "cancels the turn",
  sessionId: "never sent: C keys nothing on sessions",
  purpose: "never sent",
});

// An image DSH holds as an attachment, read by the adapter beforehand.
export type PreparedImage = {data: string; mimeType: string; handleText?: string};
export type Images = ReadonlyMap<string, PreparedImage>;

type DshBlock = DshMessage["content"][number];
type PiBlock = AssistantMessage["content"][number];

const textOf = (content: readonly DshBlock[]) => content.flatMap(block => block.type === "text" ? [block.text] : []).join("");

function userContent(content: readonly DshBlock[], images: Images): (TextContent | ImageContent)[] {
  const out: (TextContent | ImageContent)[] = [];
  for (const block of content) {
    if (block.type === "text") { if (block.text.length) out.push({type: "text", text: block.text}); }
    else if (block.type === "image") {
      const image = images.get(block.attachment.attachmentId);
      if (!image) throw new Error(`image ${block.attachment.attachmentId} was not prepared for the request`);
      if (image.handleText) out.push({type: "text", text: image.handleText});
      out.push({type: "image", data: image.data, mimeType: image.mimeType});
    }
  }
  return out;
}

// Pi's partial skeleton for an assistant message: content blocks keep their keys in
// place with the text emptied, so filling them in again restores the JSON byte for byte.
// Redacted thinking stays whole: its text is not readable and DSH never sees it.
function hollow(block: PiBlock): PiBlock {
  if (block.type === "text") return {...block, text: ""};
  if (block.type === "thinking") return block.redacted ? block : {...block, thinking: ""};
  return {...block, arguments: {}};
}
const isBone = (block: unknown): block is PiBlock => {
  if (typeof block !== "object" || block === null) return false;
  const b = block as Record<string, unknown>;
  if (b.type === "text") return typeof b.text === "string";
  if (b.type === "thinking") return typeof b.thinking === "string";
  return b.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string" && typeof b.arguments === "object" && b.arguments !== null;
};
const kindOf = (block: PiBlock) => block.type === "text" ? "text" : block.type === "thinking" ? "reasoning" : "tool-call";

export function replayOf(model: string, message: Done["message"]): ReplayEnvelope {
  const content = message.content as PiBlock[];
  return {response: {kind: replayKind, v: replayVersion, model, message: {...message, content: content.map(hollow)}},
    blocks: content.map(block => ({type: kindOf(block)}))};
}

// C's reply as C sent it, or undefined when the envelope does not describe exactly
// these blocks: max-token truncation and interruption drop blocks, and another
// provider's or model's reply has no envelope of ours.
export function restoreReply(message: Extract<DshMessage, {role: "assistant"}>): AssistantMessage | undefined {
  const source = message.source;
  const replay = source.replayState as ReplayEnvelope | undefined;
  const response = replay?.response as {kind?: unknown; v?: unknown; model?: unknown; message?: AssistantMessage} | undefined;
  if (source.provider !== provider || !response || response.kind !== replayKind || response.v !== replayVersion ||
      response.model !== source.model || !Array.isArray(replay?.blocks)) return undefined;
  const skeleton = response.message;
  if (!skeleton || skeleton.role !== "assistant" || !Array.isArray(skeleton.content)) return undefined;
  const blocks = message.content;
  if (blocks.length !== skeleton.content.length || replay.blocks.length !== blocks.length) return undefined;
  const content: PiBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const kept = blocks[i], bone = skeleton.content[i] as unknown, entry = replay.blocks[i] as {type?: unknown} | null;
    // What DSH stored may be damaged: anything unexpected means the plain reply.
    if (!isBone(bone) || typeof entry !== "object" || entry === null || entry.type !== kindOf(bone) || kindOf(bone) !== kept.type) return undefined;
    if (bone.type === "text" && kept.type === "text") content.push({...bone, text: kept.text});
    else if (bone.type === "thinking" && kept.type === "reasoning") content.push(bone.redacted ? bone : {...bone, thinking: kept.text});
    else if (bone.type === "toolCall" && kept.type === "tool-call") {
      if (bone.id !== kept.id || bone.name !== kept.name) return undefined;
      let args: unknown;
      try { args = JSON.parse(kept.arguments || "{}"); } catch { return undefined; }
      if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
      content.push({...bone, arguments: args as ToolCall["arguments"]});
    } else return undefined;
  }
  return {...skeleton, content};
}

// A reply that is not C's as C sent it: what DSH kept of it, as plain text and tool
// calls. Reasoning goes: without its provider's signature no model can take it back.
function foreignReply(message: Extract<DshMessage, {role: "assistant"}>): AssistantMessage | undefined {
  const content: PiBlock[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.length) content.push({type: "text", text: block.text});
    else if (block.type === "tool-call") {
      let args: unknown = {};
      try { args = JSON.parse(block.arguments || "{}"); } catch {}
      content.push({type: "toolCall", id: block.id, name: block.name,
        arguments: (typeof args === "object" && args !== null && !Array.isArray(args) ? args : {}) as ToolCall["arguments"]});
    }
  }
  if (!content.length) return undefined;
  return {role: "assistant", content, api: "dsh-foreign", provider: message.source.provider ?? "dsh", model: message.source.model ?? "",
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop", timestamp: 0};
}

const tool = (schema: ToolSchema) => ({name: schema.name, description: schema.description, parameters: schema.parameters as never});

// The request as Pi messages. Every timestamp is 0 and every field comes from DSH's
// durable history, so the same history translates to the same JSON each time: C then
// recognizes what it already holds and A sends only what is new.
export function toPiMessages(options: Pick<GenerateOptions, "system" | "messages" | "tools">, images: Images = new Map()): PiMessage[] {
  const all = options.messages;
  let start = 0;
  const lead = [options.system ?? ""];
  while (all[start]?.role === "system") lead.push(textOf(all[start++].content));
  const tools = (options.tools ?? []).filter(schema => schema.deferLoading !== true);
  const out: PiMessage[] = [{role: "system", content: lead.filter(Boolean).join("\n\n"),
    ...(tools.length ? {toolsAdded: tools.map(tool)} : {}), timestamp: 0}];
  // Tool results carry the name of the call they answer, as Pi's do.
  const names = new Map<string, string>();
  for (const message of all.slice(start)) {
    switch (message.role) {
      case "system": {
        // C's backends take the prompt from system messages, so a later one would change
        // it and cost the live process. A reminder in the conversation keeps both.
        const text = textOf(message.content);
        if (text) out.push({role: "user", content: [{type: "text", text: `<system-reminder>\n${text.replaceAll("</system-reminder>", "<\\/system-reminder>")}\n</system-reminder>`}], timestamp: 0});
        break;
      }
      case "developer": break; // tool changes: the tools above are the current set
      case "user": {
        const content = userContent(message.content, images);
        if (content.length) out.push({role: "user", content, timestamp: 0} satisfies UserMessage);
        break;
      }
      case "assistant": {
        const reply = restoreReply(message) ?? foreignReply(message);
        if (!reply) break;
        for (const block of reply.content) if (block.type === "toolCall") names.set(block.id, block.name);
        out.push(reply);
        break;
      }
      case "tool": {
        const content = userContent(message.content, images);
        out.push({role: "toolResult", toolCallId: message.toolCallId, toolName: names.get(message.toolCallId) ?? "unknown",
          content: content.length ? content : [{type: "text", text: "(no output)"}], isError: message.isError === true, timestamp: 0} as ToolResultMessage);
        break;
      }
    }
  }
  return out;
}

// C's events as DSH chunks, one DSH block per Pi content block under the same index.
// done() ends the stream: blocks C never streamed, usage, and the finish with the
// replay envelope, which is left out when what DSH got differs from C's final message.
export class ChunkWriter {
  private ended = new Map<number, DshBlock>();
  private started = new Set<number>();
  private tools = new Map<number, {id: string; name: string}>();
  private redacted = new Set<number>();
  constructor(private readonly model: string) {}

  event(event: WireEvent): StreamChunk[] {
    const index = event.contentIndex as number;
    const block = event.block as PiBlock | undefined;
    switch (event.type) {
      case "text_start": return this.start(index, "text");
      case "thinking_start":
        if (block?.type === "thinking" && block.redacted) this.redacted.add(index);
        return this.start(index, "reasoning");
      case "toolcall_start":
        if (block?.type === "toolCall") this.tools.set(index, {id: block.id, name: block.name});
        return this.start(index, "tool-call");
      case "text_delta": return [{type: "text-delta", index, text: String(event.delta)}];
      case "thinking_delta": return this.redacted.has(index) ? [] : [{type: "reasoning-delta", index, text: String(event.delta)}];
      case "toolcall_delta": {
        const call = this.tools.get(index);
        return call ? [{type: "tool-call-delta", index, id: call.id as never, name: call.name, argumentsDelta: String(event.delta)}] : [];
      }
      case "text_end": return this.end(index, {type: "text", text: String(event.content)});
      // Redacted thinking is not text anyone can read; the envelope keeps it.
      case "thinking_end": return this.end(index, {type: "reasoning", text: this.redacted.has(index) ? "" : String(event.content)});
      case "toolcall_end": {
        const call = event.toolCall as ToolCall;
        return this.end(index, {type: "tool-call", id: call.id as never, name: call.name, arguments: JSON.stringify(call.arguments ?? {})});
      }
      default: return [];
    }
  }

  done(done: Done): StreamChunk[] {
    const message = done.message as unknown as AssistantMessage;
    const out: StreamChunk[] = [];
    let faithful = true;
    message.content.forEach((piBlock, index) => {
      const expected = this.blockOf(piBlock);
      const got = this.ended.get(index);
      if (!got) {
        // DSH orders blocks by first sight, so one it sees only now is out of C's order.
        faithful = false;
        if (!this.started.has(index)) out.push(...this.start(index, expected.type));
        out.push(...this.end(index, expected));
      } else if (JSON.stringify(got) !== JSON.stringify(expected)) faithful = false;
    });
    if (this.started.size !== message.content.length) faithful = false;
    const usage = message.usage;
    if (usage) out.push({type: "usage", usage: {inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0,
      ...(Number.isSafeInteger(usage.totalTokens) && usage.totalTokens > 0 ? {totalTokens: usage.totalTokens} : {}),
      ...(usage.cacheRead > 0 ? {cacheReadTokens: usage.cacheRead} : {}), ...(usage.cacheWrite > 0 ? {cacheWriteTokens: usage.cacheWrite} : {}),
      ...((usage.reasoning ?? 0) > 0 ? {reasoningTokens: usage.reasoning} : {})}});
    const replay = faithful ? {replayState: replayOf(this.model, done.message)} : {};
    switch (message.stopReason) {
      case "length": out.push({type: "finish", reason: {kind: "max-tokens"}, ...replay}); break;
      case "toolUse": out.push({type: "finish", reason: {kind: "tool-calls"}, ...replay}); break;
      case "stop":
        out.push(message.content.length
          ? {type: "finish", reason: {kind: "stop"}, ...replay}
          : {type: "finish", reason: {kind: "error", failure: {message: `model "${this.model}" returned a completed response with no content`, code: "EMPTY_RESPONSE"}}});
        break;
      default:
        out.push({type: "finish", reason: {kind: "error", failure: {message: message.errorMessage ?? `C ended the turn with "${message.stopReason}"`, code: "SERVER"}}});
    }
    return out;
  }

  private blockOf(block: PiBlock): DshBlock {
    if (block.type === "text") return {type: "text", text: block.text};
    if (block.type === "thinking") return {type: "reasoning", text: block.redacted ? "" : block.thinking};
    return {type: "tool-call", id: block.id as never, name: block.name, arguments: JSON.stringify(block.arguments ?? {})};
  }
  private start(index: number, blockType: DshBlock["type"]): StreamChunk[] {
    if (this.started.has(index)) return [];
    this.started.add(index);
    return [{type: "block-start", index, blockType}];
  }
  private end(index: number, block: DshBlock): StreamChunk[] {
    if (this.ended.has(index)) return [];
    this.ended.set(index, block);
    return [{type: "block-end", index, block}];
  }
}

// C's codes as the failure codes DSH acts on: CONTEXT_WINDOW_EXCEEDED compacts and
// retries, TRANSPORT and SERVER are retried, the rest are shown as they are.
export function failureCode(code: Code | undefined): string {
  switch (code) {
    case "context": return "CONTEXT_WINDOW_EXCEEDED";
    case "connection": case "interrupted": case "lost": case "gone": case "stalled": return "TRANSPORT";
    case "overloaded": return "SERVER";
    case "quota": return "QUOTA";
    case "login": case "unavailable": return "AUTH";
    case "unauthorized": return "INVALID_CREDENTIAL";
    case "token": return "MISSING_CREDENTIAL";
    case "cancelled": return "ABORTED";
    default: return "INVALID_REQUEST";
  }
}
