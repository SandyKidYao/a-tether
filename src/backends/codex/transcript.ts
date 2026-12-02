// Pi history as Codex receives it. A new or rebuilt process gets the history as native
// Responses items through thread/inject_items, so the model sees real turns, tool calls
// and results. Later messages and tool results reach a live process as turn input and
// as replies to its tool calls.
import type {ImageContent, TextContent, ToolResultMessage, UserMessage} from "@earendil-works/pi-ai";
import type {Conversation} from "../history.ts";

const dataUrl = (image: ImageContent) => `data:${image.mimeType};base64,${image.data}`;
const parts = (content: string | (TextContent | ImageContent)[]) => typeof content === "string" ? [{type: "text" as const, text: content}] : content;

// A thinking block this backend produced carries its reasoning item, with the encrypted
// content, as its signature. Only the model that wrote it can read it back.
export function reasoningItem(signature: string | undefined) {
  if (!signature?.startsWith("{")) return undefined;
  try {
    const item = JSON.parse(signature);
    return item?.type === "reasoning" && typeof item.encrypted_content === "string" ? item : undefined;
  } catch { return undefined; }
}

// toolName maps a Pi tool name to the name Codex knows the tool by.
export function historyItems(messages: readonly Conversation[], model: string, toolName: (name: string) => string) {
  const items: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      items.push({type: "message", role: "user", content: parts(msg.content).map(p => p.type === "image"
        ? {type: "input_image", image_url: dataUrl(p)} : {type: "input_text", text: p.text})});
    } else if (msg.role === "assistant") {
      let text: {type: "output_text"; text: string}[] = [];
      const flush = () => { if (text.length) items.push({type: "message", role: "assistant", content: text}); text = []; };
      for (const block of msg.content) {
        if (block.type === "text") { if (block.text) text.push({type: "output_text", text: block.text}); continue; }
        flush();
        if (block.type === "thinking") {
          const item = msg.model === model ? reasoningItem(block.thinkingSignature) : undefined;
          if (item) items.push(item);
        } else if (block.type === "toolCall") {
          items.push({type: "function_call", call_id: block.id, name: toolName(block.name), arguments: JSON.stringify(block.arguments ?? {})});
        }
      }
      flush();
    } else {
      const images = msg.content.some(p => p.type === "image");
      const text = msg.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
      items.push({type: "function_call_output", call_id: msg.toolCallId, output: images
        ? msg.content.map(p => p.type === "image" ? {type: "input_image", image_url: dataUrl(p)} : {type: "input_text", text: p.text})
        : text});
    }
  }
  return items;
}

// New user messages as the input of a turn.
export function userInput(messages: readonly UserMessage[]) {
  return messages.flatMap(msg => parts(msg.content).map(p => p.type === "image"
    ? {type: "image", url: dataUrl(p)} : {type: "text", text: p.text, text_elements: []}));
}

// A Pi tool result as the reply to the tool call Codex is waiting on.
export function toolReply(msg: ToolResultMessage) {
  const contentItems = msg.content.map(p => p.type === "image" ? {type: "inputImage", imageUrl: dataUrl(p)} : {type: "inputText", text: p.text});
  return {contentItems: contentItems.length ? contentItems : [{type: "inputText", text: ""}], success: !msg.isError};
}
