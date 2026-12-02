// Model processes kept between requests, whichever backend runs them. server.maxSessions
// limits them all together, and a full pool makes room by evicting an idle process of
// any backend. Each backend keeps its own processes and registers them here.
import {loadSettings} from "../shared/settings.ts";

export interface Pooled {
  readonly busy: boolean;
  // Its A has quit: evicted before any other idle process.
  readonly retired: boolean;
  readonly lastUsed: number;
  evict(): void;
}

const pool = new Set<Pooled>();
// How long an idle process is kept: Claude Code's prompt cache lives one hour.
let idleMs = 60 * 60_000;

export const enter = (process: Pooled) => { pool.add(process); };
export const leave = (process: Pooled) => { pool.delete(process); };
export const idleTimeout = () => idleMs;
// Tests shorten the idle timeout instead of waiting an hour.
export function setIdleTimeout(ms: number) { idleMs = ms; }

// Whether a new process may join the pool, evicting an idle one when full: first those
// whose A has quit, then the least recently used. With every slot busy the request runs
// in a process of its own.
export function admit() {
  const max = loadSettings().server.maxSessions;
  while (pool.size >= max) {
    const victim = [...pool].filter(p => !p.busy).sort((a, b) => Number(b.retired) - Number(a.retired) || a.lastUsed - b.lastUsed)[0];
    if (!victim) return false;
    pool.delete(victim);
    victim.evict();
  }
  return max > 0;
}
