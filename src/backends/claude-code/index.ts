import { cliCode, type Backend } from "../backend.ts";
import { discoverClaudeModels, getClaudeStatus } from "./claude-process.ts";
import { claudeLimits, streamClaudeCode } from "./claude-turn.ts";
import { killLive, livePool, liveProcesses, liveStats, retireLive, shutdownLive, watchLive } from "./live.ts";

// The phrases Claude Code's errors use, shared with other CLIs (../backend.ts).
export const backendCode = cliCode;

export const claudeCode: Backend = {
  name: "Claude Code",
  status: (signal) => getClaudeStatus(process.env, signal),
  models: (signal) => discoverClaudeModels(process.env, signal),
  stream: (model, context, options, hooks) => streamClaudeCode(model, context, options, model.route, hooks?.lease),
  errorCode: backendCode,
  limit: model => claudeLimits.of(model.route),
  stats: () => ({processes: livePool().length, ...liveStats}),
  processes: () => liveProcesses().map(live => live.info()),
  watch: watchLive,
  kill: killLive,
  retire: retireLive,
  close: async () => {
    await shutdownLive();
    claudeLimits.clear();
  },
};
