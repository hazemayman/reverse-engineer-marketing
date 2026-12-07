import { cached } from "../http.js";
import { recordSpend } from "../ledger.js";

const BASE = "https://api.apify.com/v2";

/**
 * Minimal Apify client: run an Actor synchronously and return its dataset items.
 * Uses `run-sync-get-dataset-items`, which holds the request open until the run ends
 * (Apify caps that at 5 minutes). Every run counts against `maxRuns`.
 */
export class ApifyClient {
  runs = 0;
  constructor(
    private readonly token: string,
    readonly maxRuns: number,
  ) {}

  can(n = 1): boolean {
    return this.runs + n <= this.maxRuns;
  }

  async run<T = any>(actor: string, input: Record<string, unknown>, opts: { timeoutSecs?: number; limit?: number; onBilled?: (items: number) => void } = {}): Promise<T[]> {
    const id = actor.replace("/", "~");
    const timeout = opts.timeoutSecs ?? 120;
    const qs = new URLSearchParams({ format: "json", clean: "true", timeout: String(timeout) });
    if (opts.limit) qs.set("limit", String(opts.limit));
    const url = `${BASE}/acts/${id}/run-sync-get-dataset-items?${qs}`;
    return cached(`apify:${id}:${JSON.stringify(input)}:${opts.limit ?? ""}`, async () => {
      if (!this.can()) throw new Error(`Apify run budget (${this.maxRuns}) reached`);
      this.runs++;
      recordSpend("apify", 1, "runs", id);
      const res = await fetch(url, {
        method: "POST",
        // The token goes in a header, never in the URL (URLs end up in logs and the cache key).
        headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout((timeout + 20) * 1000),
      });
      const json = (await res.json().catch(() => null)) as any;
      if (!res.ok) throw new Error(`apify ${actor}: ${json?.error?.message ?? `HTTP ${res.status}`}`);
      const items = (Array.isArray(json) ? json : []) as T[];
      // Only a real run reaches this line: cached answers cost nothing and are not counted.
      opts.onBilled?.(items.length);
      return items;
    });
  }
}

export function apifyTokenFromEnv(): string | undefined {
  return process.env.APIFY_TOKEN || process.env.APIFY_API_TOKEN || undefined;
}
