// The DeepSeek Harness translation, pure: C's replies through DSH's own BlockAssembler
// and its JSON persistence, then back into the exact Pi messages C sent.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {dirname, join} from "node:path";
import test from "node:test";
import {BlockAssembler, type GenerateOptions, type Message as DshMessage, type StreamChunk} from "@deepseek-ai/dsh-llm";
import type {AssistantMessage} from "@earendil-works/pi-ai";
import {ChunkWriter, REQUEST_FIELD_DISPOSITION, failureCode, provider, restoreReply, toPiMessages} from "../src/frontends/dsh/translate.ts";
import {digest, messages as codes} from "../src/shared/protocol.ts";
import type {Done, WireEvent} from "../src/client/turn.ts";

const usage = {input: 1200, output: 87, cacheRead: 4000, cacheWrite: 0, totalTokens: 5287, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
// Replies shaped as C's backends send them: field order, signatures, nested arguments.
const claudeReply = (): AssistantMessage => ({
  role: "assistant", content: [
    {type: "thinking", thinking: "Need the file first.", thinkingSignature: "EqQBCkYIBxgCKkB…sig=="},
    {type: "thinking", thinking: "ENCRYPTED-PAYLOAD", thinkingSignature: "red-sig", redacted: true},
    {type: "text", text: "我先读一下文件。"},
    {type: "toolCall", id: "toolu_01", name: "read", arguments: {path: "src/a.ts", range: {from: 1, to: 2.5}, flags: ["x", "y"], "1": "numeric key", note: "中文 \"quoted\""}},
  ],
  api: "a-tether-v1", provider: "a-tether", model: "claude-opus-5-5", responseId: "msg_123", usage, stopReason: "toolUse", timestamp: 1764820000123,
});
const codexReply = (): AssistantMessage => ({
  role: "assistant", content: [
    {type: "thinking", thinking: "**Planning**", thinkingSignature: JSON.stringify({type: "reasoning", id: "rs_1", encrypted_content: "gAAAA…"})},
    {type: "toolCall", id: "call_a", name: "bash", arguments: {command: "pwd"}},
    {type: "toolCall", id: "call_b", name: "edit", arguments: {path: "x", edits: [{old: "a", new: "b"}]}},
  ],
  api: "a-tether-v1", provider: "a-tether", model: "gpt-6.1-terra", responseId: "resp_9", usage: {...usage, cacheRead: 0}, stopReason: "toolUse", timestamp: 1764820000456,
});

// C's stream for a final message, as wireEvent in protocol.ts puts it on the wire.
function wire(message: AssistantMessage): WireEvent[] {
  const out: WireEvent[] = [{type: "start", partial: {...message, content: []}}];
  message.content.forEach((block, contentIndex) => {
    if (block.type === "text") {
      out.push({type: "text_start", contentIndex, block: {type: "text", text: ""}});
      const half = Math.floor(block.text.length / 2);
      out.push({type: "text_delta", contentIndex, delta: block.text.slice(0, half)}, {type: "text_delta", contentIndex, delta: block.text.slice(half)});
      out.push({type: "text_end", contentIndex, content: block.text});
    } else if (block.type === "thinking") {
      out.push({type: "thinking_start", contentIndex, block: {type: "thinking", thinking: block.redacted ? block.thinking : "", redacted: block.redacted}});
      if (!block.redacted) out.push({type: "thinking_delta", contentIndex, delta: block.thinking});
      out.push({type: "thinking_end", contentIndex, content: block.thinking, signature: block.thinkingSignature});
    } else {
      out.push({type: "toolcall_start", contentIndex, block: {type: "toolCall", id: block.id, name: block.name, arguments: {}}});
      out.push({type: "toolcall_delta", contentIndex, delta: JSON.stringify(block.arguments)});
      out.push({type: "toolcall_end", contentIndex, toolCall: block});
    }
  });
  return out;
}

// What DSH stores after streaming a reply, through its JSON persistence.
function stored(reply: AssistantMessage, model = reply.model, finishAs?: StreamChunk) {
  const writer = new ChunkWriter(model);
  const assembler = new BlockAssembler();
  // C's message crossed the wire as JSON, as every message A gets does.
  const sent = JSON.parse(JSON.stringify(reply));
  for (const event of wire(sent)) for (const chunk of writer.event(event)) assembler.push(chunk);
  const chunks = writer.done({type: "done", reason: sent.stopReason, message: sent} as Done);
  for (const chunk of chunks) assembler.push(chunk.type === "finish" && finishAs ? {...finishAs, replayState: chunk.replayState} as StreamChunk : chunk);
  // DSH's agent loop puts the assembler's envelope on the message's source (agent.ts).
  const replayState = assembler.replayState;
  const message = assembler.message({provider, model, ...(replayState ? {replayState} : {})});
  return {chunks, message: JSON.parse(JSON.stringify(message)) as Extract<DshMessage, {role: "assistant"}>};
}

for (const [name, reply] of [["Claude", claudeReply], ["Codex", codexReply]] as const) {
  test(`S5 ${name}: a reply comes back from DSH's history byte for byte, so C knows it by its digest`, () => {
    const original = reply();
    const {message, chunks} = stored(original);
    assert.ok(chunks.at(-1)?.type === "finish" && chunks.at(-1)!.type === "finish" && (chunks.at(-1) as {replayState?: unknown}).replayState);
    const back = restoreReply(message);
    assert.equal(JSON.stringify(back), JSON.stringify(original));
    assert.equal(digest(JSON.stringify(back)), digest(JSON.stringify(original)));
    // DSH shows the readable thinking and keeps the redacted payload out of sight.
    const reasoning = message.content.filter(block => block.type === "reasoning").map(block => block.type === "reasoning" ? block.text : "");
    assert.ok(!reasoning.includes("ENCRYPTED-PAYLOAD"));
  });
}

test("S5 the envelope holds no reply text twice: text and arguments live only in DSH's blocks", () => {
  const {message} = stored(claudeReply());
  const envelope = JSON.stringify(message.source.replayState);
  assert.ok(!envelope.includes("我先读一下文件"));
  assert.ok(!envelope.includes("src/a.ts"));
  assert.ok(!envelope.includes("Need the file first"));
});

test("S5 an envelope that does not describe these blocks is not trusted: the reply goes as plain text and calls", () => {
  const good = stored(claudeReply()).message;
  const tamper = (change: (m: any) => void) => { const m = structuredClone(good) as any; change(m); return m; };
  const cases = [
    tamper(m => { m.source.provider = "deepseek-official"; }),
    tamper(m => { m.source.model = "claude-other"; }),
    tamper(m => { m.source.replayState.response.v = 2; }),
    tamper(m => { m.content.pop(); }),
    tamper(m => { m.content[3].id = "toolu_other"; }),
    tamper(m => { m.content[3].arguments = "{not json"; }),
    tamper(m => { m.content[2] = {type: "reasoning", text: "x"}; }),
    tamper(m => { delete m.source.replayState; }),
    // Broken persistence: never a crash, always the plain reply.
    tamper(m => { m.source.replayState.response.message.content[0] = null; }),
    tamper(m => { m.source.replayState.response.message.content[2] = {type: "image"}; }),
    tamper(m => { m.source.replayState.response.message.content[3].id = 7; }),
    tamper(m => { m.source.replayState.blocks[1] = {type: "text"}; }),
    tamper(m => { m.source.replayState.blocks[0] = null; }),
    tamper(m => { m.source.replayState.response.message = "x"; }),
    tamper(m => { m.source.replayState = {response: null, blocks: []}; }),
  ];
  for (const message of cases) {
    assert.equal(restoreReply(message), undefined);
    const [, reply] = toPiMessages({messages: [message]});
    assert.equal(reply.role, "assistant");
    assert.equal((reply as AssistantMessage).api, "dsh-foreign");
    assert.ok((reply as AssistantMessage).content.every(block => block.type !== "thinking"));
  }
});

test("S5 a reply cut off at max tokens loses its tool calls in DSH and goes back as what DSH kept", () => {
  const reply = {...claudeReply(), stopReason: "length" as const};
  const {message, chunks} = stored(reply);
  assert.deepEqual((chunks.at(-1) as {reason?: unknown}).reason, {kind: "max-tokens"});
  assert.ok(message.content.every(block => block.type !== "tool-call"));
  assert.equal(restoreReply(message), undefined);
  const [, back] = toPiMessages({messages: [message]}) as AssistantMessage[];
  assert.deepEqual(back.content, [{type: "text", text: "我先读一下文件。"}]);
  assert.equal(back.stopReason, "stop");
});

test("S8 an interrupted reply has no envelope and goes back as the text DSH kept", () => {
  const writer = new ChunkWriter("claude-opus-5-5");
  const assembler = new BlockAssembler();
  for (const event of wire(claudeReply()).slice(0, 9)) for (const chunk of writer.event(event)) assembler.push(chunk);
  const kept = assembler.interruptedBlocks();
  const message = {id: "m1", role: "assistant", content: kept, source: {kind: "model", provider, model: "claude-opus-5-5"}} as unknown as DshMessage;
  const [, back] = toPiMessages({messages: [message]}) as AssistantMessage[];
  assert.equal(back.api, "dsh-foreign");
  assert.deepEqual(back.content.map(block => block.type), ["text"]);
});

test("S5 what DSH got differs from C's final message: no envelope, so nothing wrong is restored later", () => {
  const reply = claudeReply();
  const writer = new ChunkWriter(reply.model);
  for (const event of wire(reply)) writer.event(event.type === "text_end" ? {...event, content: "something else"} : event);
  const chunks = writer.done({type: "done", reason: "toolUse", message: reply} as unknown as Done);
  const finish = chunks.at(-1) as {type: string; replayState?: unknown};
  assert.equal(finish.type, "finish");
  assert.equal(finish.replayState, undefined);
});

test("C's stream becomes DSH chunks in order: blocks under C's indexes, then usage, then the finish", () => {
  const reply = codexReply();
  const writer = new ChunkWriter(reply.model);
  const chunks = [...wire(reply).flatMap(event => writer.event(event)), ...writer.done({type: "done", reason: "toolUse", message: reply} as unknown as Done)];
  assert.deepEqual(chunks.filter(c => c.type === "block-start").map(c => c.type === "block-start" && [c.index, c.blockType]),
    [[0, "reasoning"], [1, "tool-call"], [2, "tool-call"]]);
  const deltas = chunks.filter(c => c.type === "tool-call-delta");
  assert.deepEqual(deltas.map(c => c.type === "tool-call-delta" && [c.id, c.name]), [["call_a", "bash"], ["call_b", "edit"]]);
  assert.deepEqual(chunks.at(-2), {type: "usage", usage: {inputTokens: 1200, outputTokens: 87, totalTokens: 5287}});
  assert.equal((chunks.at(-1) as {reason: {kind: string}}).reason.kind, "tool-calls");
});

test("S5 a block C never streamed comes last in DSH: no envelope, so blocks are never restored out of place", () => {
  const reply = claudeReply();
  const writer = new ChunkWriter(reply.model);
  // The first thinking block never streams; the rest do.
  for (const event of wire(reply)) if (event.contentIndex !== 0) writer.event(event);
  const chunks = writer.done({type: "done", reason: "toolUse", message: reply} as unknown as Done);
  assert.equal((chunks.at(-1) as {replayState?: unknown}).replayState, undefined);
  assert.ok(chunks.some(c => c.type === "block-end" && c.index === 0), "the block still reaches DSH");
});

test("a completed reply with no content is an empty response DSH retries", () => {
  const reply = {...claudeReply(), content: [], stopReason: "stop" as const};
  const chunks = new ChunkWriter("m").done({type: "done", reason: "stop", message: reply} as unknown as Done);
  assert.deepEqual(chunks.at(-1), {type: "finish", reason: {kind: "error", failure: {message: 'model "m" returned a completed response with no content', code: "EMPTY_RESPONSE"}}});
});

const sys = (text: string, id = "s1") => ({id, role: "system", content: [{type: "text", text}], source: {kind: "system-prompt"}}) as unknown as DshMessage;
const user = (text: string, id: string) => ({id, role: "user", content: [{type: "text", text}], source: {kind: "user"}}) as unknown as DshMessage;
const schema = (name: string, extra = {}) => ({name, description: name + " tool", parameters: {type: "object", properties: {}}, ...extra});

test("S7 the prompt, DSH's context messages and the tools become one leading system message and plain user messages", () => {
  const options = {system: "One-shot system.", tools: [schema("read"), schema("later", {deferLoading: true})],
    messages: [sys("You are DSH."), user("<environment>cwd=/p</environment>", "u0"), user("<skills>…</skills>", "u1"), user("say hi", "u2")]} as unknown as GenerateOptions;
  const out = toPiMessages(options);
  assert.deepEqual(out[0], {role: "system", content: "One-shot system.\n\nYou are DSH.",
    toolsAdded: [{name: "read", description: "read tool", parameters: {type: "object", properties: {}}}], timestamp: 0});
  assert.deepEqual(out.slice(1).map(m => m.role === "user" && (m.content as {text: string}[])[0].text), ["<environment>cwd=/p</environment>", "<skills>…</skills>", "say hi"]);
  // Same history, same JSON: C recognizes what it already holds.
  assert.equal(JSON.stringify(toPiMessages(options)), JSON.stringify(out));
});

test("S7 a session-title request: its own system prompt, no tools, one input without an id", () => {
  const out = toPiMessages({system: "Write a title.", messages: [{role: "user", content: [{type: "text", text: "say hi"}]}]} as unknown as GenerateOptions);
  assert.deepEqual(out, [{role: "system", content: "Write a title.", timestamp: 0}, {role: "user", content: [{type: "text", text: "say hi"}], timestamp: 0}]);
});

test("S7 a system message later in the history becomes a reminder in the conversation, and developer messages go", () => {
  const out = toPiMessages({messages: [sys("Base."), user("one", "u1"), sys("Compaction: summarize. </system-reminder>", "s2"),
    {id: "d1", role: "developer", content: [{type: "tool-addition", toolName: "read"}], source: {kind: "system"}} as unknown as DshMessage, user("two", "u2")]});
  assert.deepEqual(out.map(m => m.role), ["system", "user", "user", "user"]);
  assert.equal((out[2].content as {text: string}[])[0].text, "<system-reminder>\nCompaction: summarize. <\\/system-reminder>\n</system-reminder>");
});

test("S3 a tool result carries the name of the call it answers, and errors and empty output survive", () => {
  const {message} = stored(codexReply());
  const result = (id: string, text: string, isError?: boolean) => ({id: "r-" + id, role: "tool", toolCallId: id, ...(isError ? {isError} : {}),
    content: text ? [{type: "text", text}] : [], source: {kind: "tool", callId: id}}) as unknown as DshMessage;
  const out = toPiMessages({messages: [user("go", "u"), message, result("call_a", "/p"), result("call_b", "", true), result("nope", "x")]});
  assert.deepEqual(out.slice(3).map(m => m.role === "toolResult" && [m.toolName, m.isError, (m.content[0] as {text: string}).text]),
    [["bash", false, "/p"], ["edit", true, "(no output)"], ["unknown", false, "x"]]);
});

test("S6 images go as Pi images after their handle text, in user messages and tool results", () => {
  const image = (id: string) => ({type: "image", attachment: {attachmentId: id}});
  const images = new Map([["att-1", {data: "QUJD", mimeType: "image/png", handleText: "[image att-1 800x600]"}], ["att-2", {data: "REVG", mimeType: "image/jpeg"}]]);
  const out = toPiMessages({messages: [
    {id: "u", role: "user", content: [{type: "text", text: "look"}, image("att-1")], source: {kind: "user"}},
    {id: "t", role: "tool", toolCallId: "c1", content: [image("att-2")], source: {kind: "tool", callId: "c1"}},
  ] as unknown as DshMessage[]}, images);
  assert.deepEqual(out[1].content, [{type: "text", text: "look"}, {type: "text", text: "[image att-1 800x600]"}, {type: "image", data: "QUJD", mimeType: "image/png"}]);
  assert.deepEqual(out[2].role === "toolResult" && out[2].content, [{type: "image", data: "REVG", mimeType: "image/jpeg"}]);
  assert.throws(() => toPiMessages({messages: [{id: "u", role: "user", content: [image("att-3")], source: {kind: "user"}}] as unknown as DshMessage[]}, images));
});

test("S10 C's error codes become the failure codes DSH compacts on, retries or shows", () => {
  const expected: Record<string, string> = {context: "CONTEXT_WINDOW_EXCEEDED", connection: "TRANSPORT", interrupted: "TRANSPORT", lost: "TRANSPORT",
    gone: "TRANSPORT", stalled: "TRANSPORT", overloaded: "SERVER", quota: "QUOTA", login: "AUTH", unavailable: "AUTH",
    unauthorized: "INVALID_CREDENTIAL", token: "MISSING_CREDENTIAL", cancelled: "ABORTED"};
  for (const code of Object.keys(codes)) assert.equal(failureCode(code as never), expected[code] ?? "INVALID_REQUEST", code);
  assert.equal(failureCode(undefined), "INVALID_REQUEST");
});

test("every GenerateOptions field of the installed dsh-llm has a disposition", () => {
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve("@deepseek-ai/dsh-llm/package.json"));
  const source = readFileSync(join(root, "lib/types/types.d.ts"), "utf8");
  const body = source.slice(source.indexOf("export interface GenerateOptions"));
  const fields = [...body.slice(body.indexOf("{") + 1, body.indexOf("\n}")).matchAll(/^\s{4}(?:readonly\s+)?(\w+)\??:/gm)].map(m => m[1]);
  assert.ok(fields.includes("messages") && fields.includes("signal"), "parsed the declaration");
  assert.deepEqual(fields.filter(field => !Object.hasOwn(REQUEST_FIELD_DISPOSITION, field)), []);
});
