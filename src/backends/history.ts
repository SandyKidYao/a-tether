// Pi history as every backend receives it: normalized like Pi's own providers and
// keyed for matching a live process whose history is a prefix of a request's.
import {createHash} from "node:crypto";
import type {Message} from "@earendil-works/pi-ai";

export type Conversation = Exclude<Message, {role: "system"}>;

// Pi's providers skip failed or aborted replies, whose partial content must not be
// replayed, and answer tool calls that never got a result. pi-ai does not export the
// helper that does this, so the same rule lives here.
export function normalizeMessages(messages: readonly Message[]): Conversation[] {
  const out: Conversation[] = [];
  let pending: {id: string; name: string}[] = [];
  const answered = new Set<string>();
  const close = () => {
    for (const call of pending) if (!answered.has(call.id)) out.push({role: "toolResult", toolCallId: call.id,
      toolName: call.name, content: [{type: "text", text: "No result provided"}], isError: true, timestamp: Date.now()});
    pending = [];
    answered.clear();
  };
  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role === "assistant") {
      close();
      if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
      pending = msg.content.flatMap(b => b.type === "toolCall" ? [{id: b.id, name: b.name}] : []);
      out.push(msg);
    } else if (msg.role === "toolResult") {
      answered.add(msg.toolCallId);
      out.push(msg);
    } else {
      close();
      out.push(msg);
    }
  }
  close();
  return out;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

// A live process matches a request when its keys are a prefix of the request's keys.
// Replies are keyed by response and call IDs only: a Pi tool may rewrite its call's
// arguments in place (edit parses a JSON-string `edits`), so their content can differ.
export function messageKey(msg: Conversation) {
  if (msg.role === "assistant") {
    const calls = msg.content.flatMap(b => b.type === "toolCall" ? [b.id] : []).join(",");
    return msg.responseId ? `a:${msg.responseId}:${calls}` : "a#" + digest(msg.content);
  }
  if (msg.role === "toolResult") return `r:${msg.toolCallId}:` + digest([msg.content, msg.isError]);
  return "u:" + digest(msg.content);
}
