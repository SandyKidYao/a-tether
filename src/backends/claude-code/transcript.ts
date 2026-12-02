// Pi history as Claude Code receives it: rendered either as text records or as native
// content. Normalizing and keying live in ../history.ts.
import type {ToolResultMessage, UserMessage} from "@earendil-works/pi-ai";
import type {Conversation} from "../history.ts";

// A new or rebuilt process gets the whole history as text records in one user message,
// retaining call IDs and images. History names tools the way Claude must call them,
// so the model does not copy Pi's bare names into new calls.
export function transcript(messages: readonly Conversation[], toolName: (name: string) => string) {
  const blocks: unknown[] = [];
  for (const msg of messages) {
    const parts = typeof msg.content === "string" ? [{type: "text" as const, text: msg.content}] : msg.content;
    const content = parts.flatMap((p): unknown[] => {
      if (p.type === "image") return [{type: "image", attachment: true}];
      if (p.type === "thinking") return [];
      if (p.type === "toolCall") return [{...p, name: toolName(p.name)}];
      return [p];
    });
    const record = msg.role === "toolResult"
      ? {role: msg.role, toolCallId: msg.toolCallId, name: toolName(msg.toolName), isError: msg.isError, content}
      : {role: msg.role, content};
    blocks.push({type: "text", text: JSON.stringify(record)});
    for (const p of parts) if (p.type === "image") blocks.push({type: "image", source: {type: "base64", media_type: p.mimeType, data: p.data}});
  }
  return blocks;
}

// Later user messages reach a live process as ordinary content.
export function userContent(messages: readonly UserMessage[]) {
  return messages.flatMap(msg => typeof msg.content === "string" ? [{type: "text", text: msg.content}]
    : msg.content.map(p => p.type === "image" ? {type: "image", source: {type: "base64", media_type: p.mimeType, data: p.data}} : {type: "text", text: p.text}));
}

// A Pi tool result as the MCP result of the call Claude Code is waiting on.
export function mcpResult(msg: ToolResultMessage) {
  return {
    content: msg.content.map(p => p.type === "image" ? {type: "image", data: p.data, mimeType: p.mimeType} : {type: "text", text: p.text}),
    ...(msg.isError ? {isError: true} : {}),
  };
}
