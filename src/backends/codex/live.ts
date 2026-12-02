// Long-lived Codex app-server processes, one per Pi conversation, shaped like the Claude
// Code ones (../claude-code/live.ts). Each holds one ephemeral thread whose history is
// native. Pi's tools are dynamic tools: a call reaches C as an item/tool/call request,
// which stays unanswered until Pi sends the result with its next request.
import type {ToolResultMessage, UserMessage} from "@earendil-works/pi-ai";
import type {ExitReason, ProcessExit, ProcessInfo} from "../backend.ts";
import type {Conversation} from "../history.ts";
import {enter, idleTimeout, leave} from "../pool.ts";
import {backendName, CodexProcess, stopAllCodex} from "./process.ts";
import {toolReply, userInput} from "./transcript.ts";

export type DynamicTool = {type: "function"; name: string; description: string; inputSchema: unknown};
// Everything fixed when the process starts. model is the public ID, for C's console.
export type Spec = {command: string; route: string; model: string; system: string; tools: DynamicTool[]; catalog: string};
// A new turn, with history to inject first when the process is new; or the results of
// the tool calls the process waits on.
export type Input = {kind: "turn"; items?: unknown[]; input: unknown[]; effort?: string} |
  {kind: "results"; results: Map<string, ReturnType<typeof toolReply>>};
// Where a request leaves the process: waiting for Pi's tool results, done with its reply
// while Codex closes the turn, or idle.
export type End = {state: "awaitingTools"; pending: string[]} | {state: "finishing"} | {state: "idle"};
// Translates one request's share of the notifications into Pi events.
export interface Segment {
  onNotification(method: string, params: any): End | undefined;
  // The reply called a tool Codex does not know, so Codex answered it itself and the
  // thread no longer matches Pi's history.
  readonly diverged: boolean;
}

const pool = new Set<LiveCodex>();
const running = new Set<LiveCodex>();
const watchers = new Set<(exit: ProcessExit) => void>();
export const codexStats = {started: 0, reused: 0};

export class LiveCodex {
  state: "generating" | "awaitingTools" | "finishing" | "idle" | "dead" = "generating";
  consumed: string[] = [];
  pending: string[] = [];
  busy = true;
  readonly started = Date.now();
  lastUsed = this.started;
  reuses = 0;
  holding = 0;
  pendingNames: string[] = [];
  retired = false;
  effort?: string;
  // The turn whose output belongs to the active request. Items Codex echoes for injected
  // history carry another turn ID.
  turnId?: string;
  // Between sending turn/start and its answer, the turn/started of the new turn may come.
  private starting = false;
  private reclaimAt?: number;
  private diverged = false;
  private reason: unknown;
  private failing = false;
  private held = new Map<string, number | string>();
  private buffered = new Map<string, ReturnType<typeof toolReply>>();
  private active?: {segment: Segment; resolve(): void; reject(error: unknown): void};
  private timer?: NodeJS.Timeout;
  private constructor(readonly spec: Spec, readonly pooled: boolean, private readonly codex: CodexProcess, private readonly thread: string) {
    codex.on({notification: (method, params) => this.handle(method, params), request: (id, method, params) => this.request(id, method, params)});
    void codex.exited.then(() => this.kill(undefined, "exited"));
  }

  static async start(spec: Spec, pooled: boolean) {
    const codex = await CodexProcess.start(spec.catalog);
    try {
      const started = await codex.request("thread/start", {model: spec.route, ephemeral: true, approvalPolicy: "never",
        sandbox: "read-only", baseInstructions: spec.system, experimentalRawEvents: true, dynamicTools: spec.tools});
      const thread = started?.thread?.id;
      if (typeof thread !== "string") throw new Error("Codex started no thread");
      const live = new LiveCodex(spec, pooled, codex, thread);
      codexStats.started++;
      running.add(live);
      if (pooled) { pool.add(live); enter(live); }
      return live;
    } catch (error) {
      await codex.stop();
      throw error;
    }
  }

  get pid() { return this.codex.pid; }

  // Feeds this request's input and resolves when its segment of output is over.
  async run(input: Input, segment: Segment, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.state === "dead") throw this.reason;
    clearTimeout(this.timer);
    this.reclaimAt = undefined;
    this.retired = false;
    this.state = "generating";
    this.pending = [];
    this.pendingNames = [];
    const done = new Promise<void>((resolve, reject) => { this.active = {segment, resolve, reject}; });
    const abort = () => this.kill(signal?.reason, signal?.reason === "lost" ? "lost" : "cancelled");
    signal?.addEventListener("abort", abort, {once: true});
    try {
      if (input.kind === "turn") {
        if (input.items?.length) await this.codex.request("thread/inject_items", {threadId: this.thread, items: input.items});
        this.effort = input.effort;
        this.starting = true;
        const started = await this.codex.request("turn/start", {threadId: this.thread, input: input.input, ...(input.effort ? {effort: input.effort} : {})});
        this.starting = false;
        if (typeof started?.turn?.id === "string") this.turnId = started.turn.id;
      } else for (const [id, result] of input.results) {
        const call = this.held.get(id);
        if (call !== undefined) { this.held.delete(id); this.codex.respond(call, result); } else this.buffered.set(id, result);
      }
    } catch (error) {
      this.fail(error);
    }
    return done.finally(() => signal?.removeEventListener("abort", abort));
  }

  // Called after a request succeeds, with the history the process now holds.
  release(consumed: string[]) {
    this.consumed = consumed;
    this.busy = false;
    this.lastUsed = Date.now();
    if (!this.pooled || this.diverged) return this.kill(undefined, this.pooled ? "diverged" : "oneshot");
    const idleMs = idleTimeout();
    this.reclaimAt = this.lastUsed + idleMs;
    this.timer = setTimeout(() => this.kill(undefined, "idle"), idleMs).unref();
  }

  retire(graceMs: number) {
    if (this.busy || this.state === "dead") return;
    if (graceMs <= 0) return this.kill(undefined, "left");
    this.retired = true;
    const at = Date.now() + graceMs;
    if (this.reclaimAt !== undefined && this.reclaimAt <= at) return;
    clearTimeout(this.timer);
    this.reclaimAt = at;
    this.timer = setTimeout(() => this.kill(undefined, "left"), graceMs).unref();
  }

  evict() { this.kill(undefined, "evicted"); }

  kill(reason?: unknown, why: ExitReason = "failed") {
    if (this.state !== "dead") {
      const history = this.busy ? this.holding : this.consumed.length;
      this.state = "dead";
      running.delete(this);
      this.reason = reason ?? new Error(["Codex process ended", this.codex.stderr()].filter(Boolean).join("; "));
      clearTimeout(this.timer);
      pool.delete(this);
      leave(this);
      void this.codex.stop();
      for (const watcher of watchers) watcher({pid: this.pid, backend: backendName, model: this.spec.model, why, history});
    }
    const active = this.active;
    this.active = undefined;
    active?.reject(this.reason);
  }

  get closed() { return this.codex.exited; }

  info(): ProcessInfo {
    return {pid: this.pid, backend: backendName, state: this.state === "dead" ? "idle" : this.state, busy: this.busy, pooled: this.pooled,
      model: this.spec.model, effort: this.effort, history: this.busy ? this.holding : this.consumed.length,
      pending: this.state === "awaitingTools" ? this.pendingNames : [], reuses: this.reuses,
      started: this.started, lastUsed: this.lastUsed, reclaimAt: this.busy ? undefined : this.reclaimAt};
  }

  private handle(method: string, params: any) {
    if (this.failing || this.state === "dead") return;
    if (method === "turn/started" && this.starting && typeof params?.turn?.id === "string") this.turnId = params.turn.id;
    const active = this.active;
    if (!active) {
      if (method === "turn/completed" && this.state === "finishing") {
        if (params?.turn?.status === "completed") this.state = "idle"; else this.kill();
      } else if (method === "rawResponseItem/completed" || method === "item/agentMessage/delta") {
        this.kill(undefined, "diverged"); // output nobody asked for: Codex went on without Pi
      }
      return;
    }
    if (method === "thread/compacted") this.diverged = true; // Pi owns the history
    try { this.end(active.segment.onNotification(method, params)); } catch (error) { this.fail(error); }
  }

  private request(id: number | string, method: string, params: any) {
    if (method !== "item/tool/call") return this.codex.refuse(id, "Unsupported request");
    const callId = params?.callId;
    if (typeof callId !== "string") { this.diverged = true; return this.codex.respond(id, {contentItems: [{type: "inputText", text: "Tool call without an ID"}], success: false}); }
    const result = this.buffered.get(callId);
    if (result !== undefined) { this.buffered.delete(callId); this.codex.respond(id, result); }
    else this.held.set(callId, id);
  }

  // A failed reply ends the process. Give Codex a moment to finish its stderr so the C
  // diagnostic line carries Codex's own error.
  private fail(error: unknown) {
    const active = this.active;
    this.active = undefined;
    this.failing = true;
    void Promise.race([this.codex.exited, new Promise(resolve => setTimeout(resolve, 1000).unref())]).then(() => {
      const detail = [error instanceof Error ? error.message : String(error), this.codex.stderr()];
      this.kill();
      active?.reject(new Error(detail.filter(Boolean).join("; ")));
    });
  }

  private end(end: End | undefined) {
    const active = this.active;
    if (!end || !active) return;
    if (active.segment.diverged) this.diverged = true;
    this.active = undefined;
    this.state = end.state;
    this.pending = end.state === "awaitingTools" ? end.pending : [];
    active.resolve();
  }
}

const sameSpec = (a: Spec, b: Spec) => a.command === b.command && a.route === b.route && a.system === b.system && a.catalog === b.catalog &&
  JSON.stringify(a.tools) === JSON.stringify(b.tools);

// Finds an idle process whose history is a prefix of this request's and whose next input
// is exactly what the request adds: the results it waits for, or new user messages. Codex
// takes its dynamic tools only when the thread starts, so other tools mean a new process.
export function reuse(spec: Spec, keys: string[], conversation: Conversation[], effort?: string) {
  const candidates = [...pool].filter(p => !p.busy && sameSpec(p.spec, spec) &&
    p.consumed.length < keys.length && p.consumed.every((key, i) => key === keys[i]));
  for (const live of candidates.sort((a, b) => b.lastUsed - a.lastUsed)) {
    const delta = conversation.slice(live.consumed.length);
    let input: Input | undefined;
    if (live.state === "awaitingTools") {
      const results = delta.filter((m): m is ToolResultMessage => m.role === "toolResult");
      const ids = new Set(results.map(m => m.toolCallId));
      if (results.length === delta.length && results.length === live.pending.length && live.pending.every(id => ids.has(id))) {
        input = {kind: "results", results: new Map(results.map(m => [m.toolCallId, toolReply(m)]))};
      }
    } else if (live.state === "idle" && delta.every(m => m.role === "user")) {
      input = {kind: "turn", input: userInput(delta as UserMessage[]), effort};
    }
    if (!input) continue;
    live.busy = true;
    live.reuses++;
    codexStats.reused++;
    return {live, input};
  }
}

export async function shutdownCodex() {
  const all = [...running];
  for (const live of all) live.kill(undefined, "shutdown");
  await Promise.all(all.map(live => live.closed));
  // Processes still starting, or discovering models, are in no pool yet.
  await stopAllCodex();
}

export const codexPool = () => [...pool];
export const codexProcesses = () => [...running];
export function watchCodex(listener: (exit: ProcessExit) => void) {
  watchers.add(listener);
  return () => { watchers.delete(listener); };
}
export function retireCodex(pids: number[], graceMs: number) {
  for (const live of [...pool]) if (live.pid !== undefined && pids.includes(live.pid)) live.retire(graceMs);
}
export function killCodex(pid: number) {
  const live = [...running].find(p => p.pid === pid);
  live?.kill(new Error("Codex process ended from the C console"), "killed");
  return !!live;
}
