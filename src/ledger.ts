// Spend ledger: every billable call (Apify run, Serper credit, SerpApi search) is
// appended to credits.jsonl, so you can see what each command and each month cost.
// Cached answers cost nothing and are not recorded. Real account balances are read
// from each vendor's own account endpoint, with that vendor's own key only.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Service = "apify" | "apify-meta" | "apify-tiktok" | "serper" | "serpapi" | "scrapecreators" | "anthropic";
export type Unit = "runs" | "credits" | "searches" | "ads" | "tokens";

export interface SpendEntry {
  at: string;
  service: Service;
  units: number;
  unit: Unit;
  note?: string;
}

const dir = () => process.env.REM_CONFIG_DIR || join(homedir(), ".config", "reverse-engineer-marketing");
const file = () => join(dir(), "credits.jsonl");

export function recordSpend(service: Service, units: number, unit: Unit, note?: string): void {
  try {
    mkdirSync(dir(), { recursive: true });
    const e: SpendEntry = { at: new Date().toISOString(), service, units, unit, ...(note ? { note } : {}) };
    appendFileSync(file(), `${JSON.stringify(e)}\n`);
  } catch {
    // the ledger is best-effort and must never break a run
  }
}

export function readLedger(): SpendEntry[] {
  try {
    if (!existsSync(file())) return [];
    return readFileSync(file(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(l => JSON.parse(l) as SpendEntry);
  } catch {
    return [];
  }
}

export type Totals = Partial<Record<Service, { units: number; unit: Unit; calls: number }>>;

export function totals(entries: SpendEntry[], since?: string): Totals {
  const out: Totals = {};
  for (const e of entries) {
    if (since && e.at < since) continue;
    const t = (out[e.service] ??= { units: 0, unit: e.unit, calls: 0 });
    t.units += e.units;
    t.calls++;
  }
  return out;
}

export function formatTotals(t: Totals): string {
  const rows = Object.entries(t).map(([s, v]) => `${s}: ${v!.units} ${v!.unit}`);
  return rows.length ? rows.join(", ") : "nothing billed (all answers came from the cache)";
}

export interface Balances {
  apify?: { usedUsd: number; limitUsd: number; cycleEnds?: string };
  serper?: { credits: number };
  serpapi?: { searchesLeft: number; usedThisMonth?: number };
}

/** Account balances straight from each vendor, each called with its own key. Never throws. */
export async function readBalances(): Promise<Balances> {
  const out: Balances = {};
  const get = async (url: string, headers: Record<string, string>) => {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      return r.ok ? ((await r.json()) as any) : null;
    } catch {
      return null;
    }
  };
  const apify = process.env.APIFY_TOKEN || process.env.APIFY_API_TOKEN;
  const serper = process.env.SERPER_API_KEY;
  const serpapi = process.env.SERPAPI_API_KEY || process.env.SERPAPI_KEY;
  const [a, s, p] = await Promise.all([
    apify ? get("https://api.apify.com/v2/users/me/limits", { authorization: `Bearer ${apify}` }) : null,
    serper ? get("https://google.serper.dev/account", { "x-api-key": serper }) : null,
    serpapi ? get(`https://serpapi.com/account.json?api_key=${encodeURIComponent(serpapi)}`, {}) : null,
  ]);
  const d = a?.data;
  if (d?.current && d?.limits) out.apify = { usedUsd: Number(d.current.monthlyUsageUsd), limitUsd: Number(d.limits.maxMonthlyUsageUsd), cycleEnds: d.monthlyUsageCycle?.endAt };
  if (typeof s?.balance === "number") out.serper = { credits: s.balance };
  if (p && (p.total_searches_left != null || p.plan_searches_left != null)) out.serpapi = { searchesLeft: Number(p.total_searches_left ?? p.plan_searches_left), usedThisMonth: p.this_month_usage != null ? Number(p.this_month_usage) : undefined };
  return out;
}

export function formatBalances(b: Balances): string[] {
  const L: string[] = [];
  if (b.apify) L.push(`Apify: $${b.apify.usedUsd.toFixed(2)} of $${b.apify.limitUsd.toFixed(2)} used this month${b.apify.cycleEnds ? ` (resets ${b.apify.cycleEnds.slice(0, 10)})` : ""}`);
  if (b.serper) L.push(`Serper: ${b.serper.credits.toLocaleString("en-US")} credits left`);
  if (b.serpapi) L.push(`SerpApi: ${b.serpapi.searchesLeft} searches left`);
  return L;
}
