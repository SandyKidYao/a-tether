import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {Code, ModelLimit} from "../../shared/protocol.ts";
import {cliCode, type Backend} from "../backend.ts";
import {codexPool, codexProcesses, codexStats, killCodex, retireCodex, shutdownCodex, watchCodex} from "./live.ts";
import {backendName, codexLimits, discoverCodexModels, getCodexStatus, readCodexLimits, type Discovery} from "./process.ts";
import {streamCodex} from "./turn.ts";

// Codex's error kinds (codexErrorInfo) first, then the phrases both CLIs share.
export function codexCode(detail: string): Code {
  if (/contextWindowExceeded|context.window|context_length_exceeded/i.test(detail)) return "context";
  if (/usageLimitExceeded|rateLimitExceeded|sessionBudgetExceeded|billing limit/i.test(detail)) return "quota";
  if (/\[unauthorized\]|not logged in|refresh token|token.*(expired|revoked)/i.test(detail)) return "login";
  if (/serverOverloaded|internalServerError|httpConnectionFailed|responseStream(ConnectionFailed|Disconnected)|responseTooManyFailedAttempts/i.test(detail)) return "overloaded";
  return cliCode(detail);
}

// Discovery starts a Codex and downloads its catalog, about five seconds, so it is kept
// for half an hour rather than redone with every refresh of C's model cache. An expired
// catalog is still answered with while a new one loads in the background.
const ttl = 30 * 60_000;
let directory: Promise<string> | undefined;
let discovered: {at: number; value: Discovery} | undefined;
let loading: Promise<Discovery> | undefined;
async function discovery(signal?: AbortSignal) {
  if (discovered && Date.now() - discovered.at < ttl) return discovered.value;
  directory ??= mkdtemp(join(tmpdir(), "a-tether-codex-catalog-"));
  loading ??= (async () => {
    try {
      const value = await discoverCodexModels(await directory!, AbortSignal.timeout(90_000));
      discovered = {at: Date.now(), value};
      return value;
    } finally { loading = undefined; }
  })();
  if (discovered) {
    loading.catch(() => {}); // the refresh failing keeps the old catalog until the next try
    return discovered.value;
  }
  if (!signal) return loading;
  signal.throwIfAborted();
  return await new Promise<Discovery>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {once: true});
    loading!.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// The limits are also read when C lists the models, in the background so the list does
// not wait: at most every five minutes, and once after half a minute for a limit whose
// reset time is unknown. A failed read keeps what C knew.
let probedAt = 0;
let probing: Promise<void> | undefined;
let quickFor: ModelLimit | undefined;
function probeLimits(catalog: string) {
  const known = codexLimits.of(backendName); // Codex's limits cover the account, not a model
  const quick = known !== undefined && known.until === undefined && known !== quickFor;
  if (probing || Date.now() - probedAt < (quick ? 30_000 : 5 * 60_000)) return;
  probedAt = Date.now();
  if (quick) quickFor = known;
  // A request that reported while the read ran has the newer word.
  probing = readCodexLimits(catalog).then(seen => { if (seen && codexLimits.of(backendName) === known) codexLimits.set(seen.limit); }, () => {})
    .finally(() => { probing = undefined; });
}

export const codex: Backend = {
  name: backendName,
  status: signal => getCodexStatus(signal),
  models: async signal => {
    const {models, catalog} = await discovery(signal);
    probeLimits(catalog);
    return models;
  },
  limit: model => codexLimits.of(model.route),
  stream: (model, context, options, hooks) => streamCodex(model, context, options, model.route, () => {
    if (!discovered) throw new Error("Codex models were not discovered");
    return discovered.value;
  }, hooks?.lease),
  errorCode: codexCode,
  stats: () => ({processes: codexPool().length, ...codexStats}),
  processes: () => codexProcesses().map(live => live.info()),
  watch: watchCodex,
  kill: killCodex,
  retire: retireCodex,
  close: async () => {
    await shutdownCodex();
    await probing;
    probedAt = 0;
    quickFor = undefined;
    codexLimits.clear();
    if (directory) await rm(await directory, {recursive: true, force: true});
    directory = undefined;
    discovered = undefined;
  },
};
