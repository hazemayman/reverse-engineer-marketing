import { cached } from "../http.js";
import { recordSpend } from "../ledger.js";

/** Serper.dev Google search: cheap and fast organic results. */
export class SerperClient {
  calls = 0;
  constructor(
    private readonly key: string,
    readonly maxCalls: number,
  ) {}

  can(n = 1): boolean {
    return this.calls + n <= this.maxCalls;
  }

  async search(q: string, locale: { country?: string; language?: string } = {}, num = 10): Promise<{ title: string; url: string; description: string; position: number }[]> {
    const body = { q, num, ...(locale.country ? { gl: locale.country.toLowerCase() } : {}), ...(locale.language ? { hl: locale.language.toLowerCase() } : {}) };
    return cached(`serper:${JSON.stringify(body)}`, async () => {
      if (!this.can()) throw new Error(`Serper call budget (${this.maxCalls}) reached`);
      this.calls++;
      const res = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": this.key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const json = (await res.json().catch(() => null)) as any;
      if (!res.ok) throw new Error(`serper: ${json?.message ?? `HTTP ${res.status}`}`);
      recordSpend("serper", Number(json?.credits ?? 1), "credits", "search");
      return normalizeSerper(json);
    });
  }
}

/** Serper → the `{ title, url, description }` rows REM reads from Scrape Creators. */
export function normalizeSerper(json: any): { title: string; url: string; description: string; position: number }[] {
  return ((json?.organic ?? []) as any[])
    .filter(r => r?.link)
    .map((r, i) => ({ title: String(r.title ?? ""), url: String(r.link), description: String(r.snippet ?? ""), position: Number(r.position ?? i + 1) }));
}

export function serperKeyFromEnv(): string | undefined {
  return process.env.SERPER_API_KEY || undefined;
}
