// Several backends as one, so the HTTP layer keeps talking to a single Backend. Models
// are listed backend by backend, each with its recommended model first, and a request
// goes to the backend that listed its model. A backend that is not installed or not
// logged in simply lists nothing.
import type {Backend, BackendHealth, BackendModel, Health} from "./backend.ts";

export function combine(backends: Backend[]): Backend {
  const health = new Map<Backend, BackendHealth>();
  // Each backend's last good catalog, kept when a refresh fails, and why it failed.
  const catalogs = new Map<Backend, BackendModel[]>();
  const failures = new Map<Backend, string>();
  // The backend that last listed each model ID.
  const owners = new Map<string, Backend>();
  const ownerOf = (model: BackendModel) => backends.find(b => b.name === model.backend) ?? backends[0];
  return {
    name: backends.map(b => b.name).join(" + "),
    async status(signal) {
      const results = await Promise.all(backends.map(async b => {
        try { return await b.status(signal); }
        catch (error) { signal?.throwIfAborted(); return {available: true, loggedIn: false, diagnostic: true, detail: (error as Error).message}; }
      }));
      backends.forEach((b, i) => health.set(b, results[i]));
      // Logged in but unable to list models: usable in name only, so it counts as a failed check.
      const list = backends.map((b, i) => {
        const failure = results[i].loggedIn ? failures.get(b) : undefined;
        return {name: b.name, ...results[i], ...(failure ? {diagnostic: true, detail: "model discovery failed: " + failure} : {})};
      });
      const usable = list.some(h => h.loggedIn);
      const combined: Health = {available: list.some(h => h.available), loggedIn: usable,
        diagnostic: !usable && list.some(h => h.diagnostic), backends: list};
      const detail = list.filter(h => h.detail).map(h => `${h.name}: ${h.detail}`).join("; ");
      return detail ? {...combined, detail} : combined;
    },
    async models(signal) {
      const ready = backends.filter(b => health.get(b)?.loggedIn);
      const lists = await Promise.all(ready.map(async b => {
        try {
          const models = await b.models(signal);
          catalogs.set(b, models);
          failures.delete(b);
          return models;
        } catch (error) {
          signal.throwIfAborted();
          failures.set(b, (error as Error).message);
          return catalogs.get(b) ?? [];
        }
      }));
      const seen = new Set<string>();
      const models = lists.flat().filter(m => !seen.has(m.id) && !!seen.add(m.id));
      if (!models.length) throw new Error(ready.map(b => `${b.name}: ${failures.get(b) ?? "no models"}`).join("; ") || "No backend is logged in");
      for (const model of models) owners.set(model.id, ownerOf(model));
      return models;
    },
    warnings: () => backends.flatMap(b => failures.has(b) ? [`${b.name}: model discovery failed: ${failures.get(b)}`] : []),
    unavailable(id) {
      const owner = owners.get(id);
      const state = owner && health.get(owner);
      if (!owner || !state || state.loggedIn) return undefined;
      return {code: state.available ? "login" : "unavailable", backend: owner.name};
    },
    limit: model => ownerOf(model).limit?.(model),
    stream: (model, context, options, hooks) => ownerOf(model).stream(model, context, options, hooks),
    errorCode: (detail, model) => (model ? ownerOf(model) : backends[0]).errorCode(detail, model),
    stats: () => backends.reduce((sum, b) => {
      const s = b.stats?.() ?? {processes: 0, started: 0, reused: 0};
      return {processes: sum.processes + s.processes, started: sum.started + s.started, reused: sum.reused + s.reused};
    }, {processes: 0, started: 0, reused: 0}),
    processes: () => backends.flatMap(b => b.processes?.() ?? []),
    watch(listener) {
      const stops = backends.map(b => b.watch?.(listener));
      return () => { for (const stop of stops) stop?.(); };
    },
    kill: pid => backends.some(b => b.kill?.(pid) ?? false),
    retire(pids, graceMs) { for (const b of backends) b.retire?.(pids, graceMs); },
    async close() { await Promise.all(backends.map(b => b.close?.())); },
  };
}
