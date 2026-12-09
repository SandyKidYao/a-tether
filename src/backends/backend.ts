import type { AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { Code, ModelLimit } from "../shared/protocol.ts";

// route is a backend-local model identifier and backend the name of the backend that
// serves the model. Only the public model crosses the wire.
export type BackendModel = Model<string> & { route: string; backend: string };

// What a backend reports about its CLI. detail is a short local diagnostic for the C
// log; it never crosses the wire.
export type BackendHealth = { available: boolean; loggedIn: boolean; diagnostic: boolean; detail?: string };
// A backend that combines others adds each one's health, by name.
export type Health = BackendHealth & { backends?: (BackendHealth & { name: string })[] };

// What C's console shows about model processes. Counts and names only: no
// conversation content and no tool arguments.
export type ProcessInfo = {
  pid?: number;
  // The backend that runs the process, such as "Claude Code" or "Codex".
  backend?: string;
  state: "generating" | "awaitingTools" | "finishing" | "idle";
  busy: boolean;
  // Kept between requests; a one-shot process ends with its request.
  pooled: boolean;
  model: string;
  effort?: string;
  // Messages of the conversation the process holds.
  history: number;
  // Names of the tool calls whose results the process waits for.
  pending: string[];
  reuses: number;
  started: number;
  lastUsed: number;
  // When an idle process is reclaimed.
  reclaimAt?: number;
};
// How a request got its process: an existing one that continues the history, a new
// one for a new conversation, a new one fed the whole history, or one outside the pool.
export type Lease = {pid?: number; how: "reused" | "started" | "rebuilt" | "oneshot"; history: number;
  added?: {results: number} | {messages: number}};
export type ExitReason = "idle" | "evicted" | "oneshot" | "diverged" | "cancelled" | "lost" | "left" | "failed" | "exited" | "killed" | "shutdown";
export type ProcessExit = {pid?: number; backend?: string; model: string; why: ExitReason; history: number};

export interface Backend {
  name: string;
  status(signal?: AbortSignal): Promise<Health>;
  models(signal: AbortSignal): Promise<BackendModel[]>;
  // hooks.lease reports which process serves the request, once it is known.
  stream(model: BackendModel, context: TranscriptContext, options: SimpleStreamOptions,
    hooks?: {lease?(lease: Lease): void}): AssistantMessageEventStream;
  // model is the one the failed request asked for, when there was one.
  errorCode(detail: string, model?: BackendModel): Code;
  // Why a model this C listed before cannot be served now (its backend is gone or logged
  // out), for a backend that combines others. undefined when the ID is simply unknown.
  unavailable?(id: string): {code: Code; backend: string} | undefined;
  // The usage limit the model is under now, as the CLI last reported it (./limits.ts).
  limit?(model: BackendModel): ModelLimit | undefined;
  // Why a logged-in backend lists no models right now, one line per backend, for the C log.
  warnings?(): string[];
  // Process counts reported by /v1/health; they carry no conversation data.
  stats?(): {processes: number; started: number; reused: number};
  // For C's console: running processes, their exits, and ending one by hand.
  processes?(): ProcessInfo[];
  watch?(listener: (exit: ProcessExit) => void): () => void;
  kill?(pid: number): boolean;
  // The A these processes served has quit: reclaim them after graceMs unless a request
  // picks them up again, and evict them first when the pool is full.
  retire?(pids: number[], graceMs: number): void;
  // Releases processes kept between requests; called once when the server stops.
  close?(): Promise<void>;
}

// A model CLI's error as a protocol code, by the phrases Claude Code and Codex share.
export function cliCode(detail: string): Code {
  if (/prompt is too long|context.(length|window)|too many tokens|maximum context/i.test(detail)) return "context";
  if (/quota|rate.limit|billing|credit|status 429|usage limit/i.test(detail)) return "quota";
  if (/not logged in|auth login|unauthorized|authentication.(failed|error)|invalid.api.key|oauth token|status 401/i.test(detail)) return "login";
  if (/overloaded|status 5\d\d|\b5(00|02|03|04|29)\b|internal server error|service unavailable|bad gateway|api_error|ECONNRESET|ETIMEDOUT|socket hang up/i.test(detail)) return "overloaded";
  if (/not installed|not found on PATH/i.test(detail)) return "unavailable";
  return "backend";
}
