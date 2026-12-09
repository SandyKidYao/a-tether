// What a backend has learned about its account's usage limits, from the CLI's own
// reports: one limit for the whole account and one per model (route), as some limits
// cover only a family of models. /v1/models reads it when it answers, so a limit shows
// as soon as it is seen and goes when it resets.
import type {ModelLimit} from "../shared/protocol.ts";

// A limit with no reset time is not trusted for longer than this.
const unknownResetMs = 60 * 60_000;

type Entry = {limit: ModelLimit; expires: number};

export class Limits {
  private account?: Entry;
  private models = new Map<string, Entry>();

  constructor(private readonly now = Date.now) {}

  // Records a limit, or clears it with undefined, for the account or for one model.
  set(limit: ModelLimit | undefined, route?: string) {
    const entry = limit && {limit, expires: limit.until ?? this.now() + unknownResetMs};
    if (route === undefined) this.account = entry;
    else if (entry) this.models.set(route, entry);
    else this.models.delete(route);
  }

  // The limit on a model: its own or the account's, whichever lasts longer.
  of(route: string): ModelLimit | undefined {
    const now = this.now();
    if (this.account && this.account.expires <= now) this.account = undefined;
    const own = this.models.get(route);
    if (own && own.expires <= now) this.models.delete(route);
    const live = [this.account, this.models.get(route)].filter(e => e !== undefined);
    return live.sort((a, b) => b.expires - a.expires)[0]?.limit;
  }

  clear() {
    this.account = undefined;
    this.models.clear();
  }
}
