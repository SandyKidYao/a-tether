// The DSH model route "a-tether": C's models, and each request run as one turn on C.
import { LlmAdapter, LlmError, contentHasImage, offloadedImageText, projectOffloadedImages, requestImageHandleText,
  requiredImageOffload, type ContentBlock, type GenerateOptions, type LlmModelBadge, type LlmModelInfo,
  type LlmResolvedModelInfo, type RequestMessage, type StreamChunk } from "@deepseek-ai/dsh-llm";
import { generationOptions, limitText, messages, type Code } from "../../shared/protocol.ts";
import { request } from "../../client/http.ts";
import type { Link } from "../../client/link.ts";
import { runTurn, TurnError, type Done, type WireEvent } from "../../client/turn.ts";
import { ChunkWriter, failureCode, toPiMessages, type PreparedImage } from "./translate.ts";

type ImageAttachmentRef = Extract<ContentBlock, {type: "image"}>["attachment"];

// A model as C lists it: pi-ai's model fields that matter here.
export type CModel = {id: string; name?: string; reasoning?: boolean; input?: string[]; contextWindow?: number; maxTokens?: number; limit?: unknown};
// The efforts C passes on, low to high. Codex takes the nearest one a model has.
export const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
const MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;

// What the adapter needs from DSH's attachment service, by duck type: its package is
// DSH's, and only images use it.
type Version = {data: Uint8Array; mediaType: string; width: number; height: number; bytes: number};
export type AttachmentStore = {readImageRequest(ref: ImageAttachmentRef, target: unknown, signal?: AbortSignal): Promise<Version>};

// Where the protocol's messages speak of Pi and its login command, DSH users are told
// what to do in DSH.
const fix = "在 DSH 的「设置 → 模型 → A-tether」里填入 C 给出的令牌，或运行 /a-tether-login <令牌>。令牌在 C 上运行 npx -y @a-tether/server token 查看。";
const dshMessages: Partial<Record<Code, string>> = {
  token: "A-tether 还没有配置令牌。" + fix,
  unauthorized: "A-tether 令牌与 C 端不一致。" + fix,
  context: "请求超出模型的上下文长度（prompt is too long）。DSH 会压缩上下文后重试。",
};
export function messageFor(code: Code | undefined, message: string) {
  if (code === "version" && message === messages.version)
    return "A 和 C 的 A-tether 版本不一致，请把两端升级到同一版本（插件版本见 DSH 的插件页，C 上运行 npx -y @a-tether/server --version 查看）。";
  return (code && dshMessages[code]) || message;
}

// The link's state as a tag beside each model in DSH's picker. The state only: DSH reads
// the tag when it lists the models, so a delay here would be that moment's and go stale.
// The sidebar light shows the current delay.
export function badgeOf(link: Pick<Link, "state">): LlmModelBadge | undefined {
  switch (link.state) {
    case "ok": return {text: "已连接", tone: "success"};
    case "unstable": return {text: "网络不稳", tone: "warning"};
    case "down": return {text: "无法连接 C", tone: "warning"};
    case "token": return {text: "令牌不对", tone: "warning"};
    case "version": return {text: "版本不一致", tone: "warning"};
    case "login": return {text: "C 上未登录", tone: "warning"};
    case "error": return {text: "C 返回错误", tone: "warning"};
    default: return undefined;
  }
}

export class ATetherAdapter extends LlmAdapter {
  // C's last answer. DSH lists only models it can offer, so the picker keeps them
  // while C is briefly unreachable, and has none before C ever answered (S2).
  private known: CModel[] = [];
  private refreshing?: Promise<CModel[]>;

  constructor(private readonly deps: {
    link: Pick<Link, "state" | "rtt">;
    // Whether the picker shows the link's state, from the plugin's config.
    badge?: () => boolean;
    attachments?: () => AttachmentStore | undefined;
    imageAccess?: (store: AttachmentStore, ref: ImageAttachmentRef) => Parameters<typeof requestImageHandleText>[2];
    timeout?: number;
  }) { super(); }

  get models(): readonly CModel[] { return this.known; }

  // Asks C for its models; keeps the last list when C does not answer.
  refresh(signal?: AbortSignal): Promise<CModel[]> {
    this.refreshing ??= (async () => {
      try {
        const listed = await (await request("/v1/models", {timeout: this.deps.timeout ?? 3000, signal})).json();
        if (Array.isArray(listed)) this.known = listed.filter((m): m is CModel => typeof m?.id === "string" && m.id.length > 0);
      } catch {}
      return this.known;
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  providerInfo(provider: string) { return {id: provider, name: "A-tether"}; }

  // A model whose usage limit is reached on C says so in place of "已连接" or "网络不稳",
  // whether or not the link's state is shown. A C that cannot be reached or refuses A is
  // said first: the list may be stale.
  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.refresh();
    const link = this.deps.badge?.() === false ? undefined : badgeOf(this.deps.link);
    return models.map(model => {
      const limit = limitText(model.limit);
      const fresh = this.deps.link.state === "ok" || this.deps.link.state === "unstable";
      const badge = !fresh && link ? link : limit ? {text: limit, tone: "warning" as const} : link;
      return {provider, id: model.id, name: model.name || model.id, inputModalities: modalities(model), ...(badge ? {badge} : {})};
    });
  }

  async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const model = this.known.find(m => m.id === id) ?? (await this.refresh(signal)).find(m => m.id === id);
    // Unknown here but maybe known to C later: C answers the request with its own error.
    if (!model) return {provider, id, name: id};
    return {provider, id, name: model.name || id, inputModalities: modalities(model),
      ...(Number.isSafeInteger(model.contextWindow) && model.contextWindow! > 0 ? {context: {contextWindow: model.contextWindow!}} : {}),
      ...(Number.isSafeInteger(model.maxTokens) && model.maxTokens! > 0 ? {defaultMaxTokens: model.maxTokens!} : {}),
      ...(model.reasoning ? {reasoning: {efforts: efforts.map(effort => ({id: effort as never, name: effort}))}} : {})};
  }

  // The images the request keeps, read from DSH's store as base64.
  private async images(options: GenerateOptions): Promise<{messages: readonly RequestMessage[]; images: Map<string, PreparedImage>}> {
    const images = new Map<string, PreparedImage>();
    if (!options.messages.some(message => contentHasImage(message.content))) return {messages: options.messages, images};
    const store = this.deps.attachments?.();
    if (!store) throw new LlmError("A-tether 需要 DSH 的附件服务才能发送图片", "UNSUPPORTED_CONTENT");
    const refs = new Map<string, ImageAttachmentRef>();
    for (const message of options.messages) for (const block of message.content)
      if (block.type === "image" && block.offloaded !== true) refs.set(block.attachment.attachmentId, block.attachment);
    const versions = new Map<string, Version>();
    await Promise.all([...refs.values()].map(async ref => {
      versions.set(ref.attachmentId, await store.readImageRequest(ref, this.imageRequestTarget("a-tether", options.model, ref), options.signal));
    }));
    const offload = requiredImageOffload(options.messages, {representation: "base64", maxBytes: MAX_REQUEST_IMAGE_BYTES},
      block => versions.get(block.attachment.attachmentId)!.bytes);
    if (offload > 0) throw new LlmError(`A-tether 这次请求的图片超过 20 MiB，还要移除最早的 ${offload} 张`, "IMAGE_OFFLOAD_REQUIRED", {offloadImages: offload});
    for (const [id, version] of versions) {
      const ref = refs.get(id)!;
      images.set(id, {data: Buffer.from(version.data).toString("base64"), mimeType: version.mediaType,
        handleText: requestImageHandleText(ref, version, this.deps.imageAccess?.(store, ref))});
    }
    const messages = projectOffloadedImages(options.messages, ref => offloadedImageText(ref, store ? this.deps.imageAccess?.(store, ref) : undefined));
    return {messages, images};
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const {messages, images} = await this.images(options);
    const context = {messages: toPiMessages({system: options.system, tools: options.tools, messages: messages as GenerateOptions["messages"]}, images)};
    const writer = new ChunkWriter(options.model);
    // runTurn calls back; DSH pulls. The queue joins the two, and a consumer that stops
    // pulling early ends the turn like a cancellation.
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const queue: StreamChunk[] = [];
    let wake: (() => void) | undefined;
    let finished: {done?: Done; error?: unknown} | undefined;
    const push = (chunks: StreamChunk[]) => { if (chunks.length) { queue.push(...chunks); wake?.(); } };
    void runTurn(options.model, context, generationOptions({reasoning: options.reasoningEffort as never, maxTokens: options.maxTokens}), signal,
      (event: WireEvent) => push(writer.event(event))).then(done => { finished = {done}; wake?.(); }, error => { finished = {error}; wake?.(); });
    try {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (finished) break;
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
      while (queue.length) yield queue.shift()!;
      if (finished.done) { yield* writer.done(finished.done); return; }
      const error = finished.error;
      if (options.signal?.aborted || (error instanceof TurnError && error.aborted)) throw new LlmError("请求已取消。", "ABORTED", {cause: error});
      if (error instanceof TurnError) throw new LlmError(messageFor(error.code, error.message), failureCode(error.code) as never, {cause: error});
      throw new LlmError(error instanceof Error ? error.message : String(error), "TRANSPORT", {cause: error});
    } finally {
      if (!finished) stop.abort("cancelled");
    }
  }
}

const modalities = (model: CModel) => {
  const input = (model.input ?? ["text"]).filter((x): x is "text" | "image" => x === "text" || x === "image");
  return input.length ? input : ["text" as const];
};
