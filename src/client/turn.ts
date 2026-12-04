// One turn on C, as every A frontend runs it: the context goes up as what C lacks, the
// turn's frames come back over as many connections as it takes, and the frontend gets
// C's events and final message. Frontends only translate: Pi builds its stream from the
// events, DeepSeek Harness its chunks.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { chainOf, digest, errorMessage, generationOptions, header, heartbeatLost, messages, type Code, type Heartbeat, type WireContext } from "../shared/protocol.ts";
import { LinkError, request, type Reply } from "./http.ts";
import { link } from "./link.ts";
import { uploadBlocked } from "./doctor.ts";

// Fire and forget: the reply does not matter. A's pings repeat what these say.
const discard = (path: string, method: string) =>
  void request(path, {method, signal: AbortSignal.timeout(5000)}).then(reply => reply.close(), () => {});

// What C holds, as far as A knows: histories by the chain of their digests, and the
// digests of C's own replies. A wrong guess costs one round trip: C answers `resync`.
const histories = new Set<string>(), replies = new Set<string>();
function remember(set: Set<string>, value: string, limit: number) {
  set.delete(value);
  set.add(value);
  while (set.size > limit) set.delete(set.values().next().value!);
}
// The context as the longest history C holds plus what was added since. C's own
// replies are named instead of sent back.
export function encodeContext(context: {messages: unknown[]}, full = false): {wire: WireContext; chain: string} {
  const digests = context.messages.map(message => digest(JSON.stringify(message)));
  let chain = "";
  const chains = digests.map(item => chain = chainOf(chain, item));
  let count = 0;
  if (!full) for (let i = chains.length; i > 0 && !count; i--) if (histories.has(chains[i - 1])) count = i;
  const add = context.messages.slice(count).map((message, i) => !full && replies.has(digests[count + i]) ? {$ref: digests[count + i]} : message);
  return {wire: {...(count ? {base: {count, chain: chains[count - 1]}} : {}), add}, chain};
}

// Why a turn ended without a reply. message is what to show; code is the protocol's
// code when there is one (`lost` when A gave up hearing nothing, `cancelled` when the
// caller aborted), backend the CLI on C that failed, when C said which.
export class TurnError extends Error {
  constructor(message: string, readonly code: Code | undefined, readonly backend?: string, readonly aborted = false) { super(message); }
}
// The turn itself failed, or C sent what A cannot read: no other connection will help.
class Failed extends Error {
  constructor(readonly code: Code, readonly backend?: string) { super(errorMessage(code, backend)); }
}
const backoff = (attempt: number) => Math.min(5000, 250 * 2 ** attempt) * (0.8 + 0.4 * Math.random());

// An event as C sends it: a Pi assistant-message event without its `partial`, and with
// block snapshots only where a block starts or ends (see wireEvent in protocol.ts).
export type WireEvent = {type: string; contentIndex?: number; [key: string]: unknown};
// C's final message, the authoritative Pi assistant message of the turn.
export type Done = {type: "done"; reason: string; message: {content: unknown[]; stopReason: string; [key: string]: unknown}};

// Runs one turn: onEvent gets each event in order; the promise resolves with the `done`
// event once C has finished, and rejects with a TurnError otherwise.
export async function runTurn(model: string, context: {messages: unknown[]}, options: ReturnType<typeof generationOptions>,
    signal: AbortSignal | undefined, onEvent: (event: WireEvent) => void): Promise<Done> {
  const id = randomUUID();
  // Frames of the turn applied so far. The turn lives on C apart from any connection:
  // when one breaks, A attaches again and continues after this frame.
  let n = 0;
  let last: Heartbeat | undefined;
  // The last time anything arrived from C for this turn.
  let heard = Date.now();
  let interval = link.interval, timeout = link.timeout;
  let done: Done | undefined;

  // Reads one connection. True when the turn is done; throws a transient LinkError when
  // the connection broke or went quiet, and anything else when the turn failed.
  async function consume(reply: Reply) {
    // C beats every interval, model output or not. A connection that stays quiet for
    // longer is dead or stuck, and another one will do better.
    const quiet = setTimeout(() => reply.close(), Math.round(2.5 * interval));
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of reply.body) {
        heard = Date.now();
        quiet.refresh();
        buffer += decoder.decode(chunk, {stream: true});
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          let frame;
          try { frame = JSON.parse(buffer.slice(0, newline)); } catch { throw new Failed("malformed"); }
          buffer = buffer.slice(newline + 1);
          if (frame?.type === "heartbeat") { last = frame; continue; }
          if (!Number.isInteger(frame?.n) || frame.n > n + 1) throw new Failed("malformed");
          if (frame.n <= n) continue; // sent again after a reconnect
          n = frame.n;
          if (frame.type === "error") {
            const code = typeof frame.code === "string" && Object.hasOwn(messages, frame.code) ? frame.code as Code : "backend";
            throw new Failed(code, typeof frame.backend === "string" ? frame.backend : undefined);
          }
          const event = frame.event;
          if (frame.type === "done" && event?.type === "done" && Array.isArray(event.message?.content)) {
            remember(replies, digest(JSON.stringify(event.message)), 256);
            done = event;
            return true;
          }
          if (frame.type !== "event" || typeof event?.type !== "string") throw new Failed("malformed");
          // A frontend that cannot apply an event got what it cannot read: retrying on
          // another connection would only replay it.
          try { onEvent(event); } catch { throw new Failed("malformed"); }
        }
      }
    } catch (error) {
      // Anything else is the connection breaking under the reader.
      if (error instanceof Failed) throw error;
      throw new LinkError(messages.interrupted, true, "interrupted");
    } finally {
      clearTimeout(quiet);
      reply.close();
    }
    throw new LinkError(messages.interrupted, true, "interrupted");
  }

  let lost = "";
  // Whether C may drop the turn when A is through with it. Not when A merely gave up
  // waiting: the turn may still finish on C, and a retry then gets it replayed.
  let release = true;
  // Ends the upload of the request, and nothing after it.
  const upload = new AbortController();
  const uploading = signal ? AbortSignal.any([signal, upload.signal]) : upload.signal;
  let suspect: NodeJS.Timeout | undefined;
  let blocked = false;
  link.track(id, () => n);
  try {
    let started = false, resynced = false, attempt = 0;
    const began = Date.now();
    let encoded = encodeContext(context);
    for (;;) {
      const body = started ? undefined : JSON.stringify({model, options, context: encoded.wire});
      // An upload shows no progress to watch, so a large one is given more time: the
      // timeout plus what the body takes at 4 KB/s.
      const patience = started ? timeout : timeout + (body!.length >> 2);
      if (blocked) throw new Failed("blocked");
      // An upload that gets no answer while pings do is suspect: a link that drops
      // large packets passes the one and never the other. A probe of a few packets
      // settles it, and then waiting out the timeout and retrying would be pointless.
      // The clock runs across attempts: the system may give each one up before it.
      if (body && !suspect) {
        const size = body.length;
        suspect = setTimeout(async () => {
          if (started || !(link.lastPong && link.lastPong > began)) return;
          link.busy({kind: "stuck", since: began});
          const verdict = await uploadBlocked(upload.signal, Math.round(1.5 * interval)).catch(() => false);
          if (started || upload.signal.aborted) return;
          if (!verdict) return link.busy({kind: resynced ? "syncing" : "uploading", bytes: size});
          blocked = true;
          upload.abort();
        }, 3 * interval + (size >> 3));
      }
      try {
        if (body && body.length > 16 * 1024) link.busy({kind: resynced ? "syncing" : "uploading", bytes: body.length});
        const reply = body
          ? await request("/v1/turns/" + id, {method: "POST", body, compress: true, timeout: patience, signal: uploading})
          : await request(`/v1/turns/${id}/events?after=${n}`, {signal, timeout: Math.min(15_000, Math.max(1000, 2.5 * interval))});
        const beat = Number(reply.headers[header.interval]), limit = Number(reply.headers[header.timeout]);
        if (!(beat > 0) || !(limit > beat)) { reply.close(); throw new Failed("malformed"); }
        interval = beat;
        timeout = limit;
        link.tune(beat, limit);
        if (!started) {
          remember(histories, encoded.chain, 64);
          // C has the request. After that only data counts as hearing from C: a link
          // that passes the few bytes of a reply's head and nothing else is not working.
          heard = Date.now();
        }
        started = true;
        attempt = 0;
        link.busy();
        if (await consume(reply)) return done!;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (blocked) continue;
        if (error instanceof LinkError && error.code === "resync" && !resynced) {
          // C lacks the history A built on, after a restart or an eviction: send it all.
          resynced = true;
          histories.clear();
          replies.clear();
          encoded = encodeContext(context, true);
          continue;
        }
        if (!(error instanceof LinkError) || !error.transient) throw error;
        // C's service is not what answers there: it or the tunnel is down, or
        // client.url is wrong. Say so at once instead of trying for minutes. Once the
        // turn runs on C, a tunnel or proxy that is being restarted is worth waiting for.
        if (!started && error.absent) throw error;
        const silent = Date.now() - heard;
        if (silent > patience) {
          lost = heartbeatLost(silent, last);
          release = false;
          throw error;
        }
        link.busy({kind: "reconnecting", since: heard});
        await sleep(backoff(attempt++), undefined, {signal: started ? signal : uploading});
      }
    }
  } catch (error) {
    if (signal?.aborted) throw new TurnError(messages.cancelled, "cancelled", undefined, true);
    if (blocked) throw new TurnError(messages.blocked, "blocked");
    if (lost) throw new TurnError(lost, "lost");
    if (error instanceof Failed) throw new TurnError(error.message, error.code, error.backend);
    if (error instanceof LinkError) throw new TurnError(error.message, error.code);
    throw new TurnError(error instanceof Error ? error.message : messages.interrupted, undefined);
  } finally {
    // Delivered, cancelled or failed: C may drop the turn. The next pings repeat it in
    // case this request does not arrive.
    clearTimeout(suspect);
    upload.abort();
    if (release || signal?.aborted) {
      link.release(id);
      discard("/v1/turns/" + id, "DELETE");
    } else link.untrack(id);
    link.busy();
  }
}
