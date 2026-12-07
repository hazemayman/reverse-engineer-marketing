import { cached } from "../http.js";
import { recordSpend } from "../ledger.js";
import type { Serp, SerpAd, SerpOrganic } from "./apify-provider.js";
import type { Locale } from "./types.js";

// SerpApi (serpapi.com) returns the live Google page including the paid ads, which
// Apify's Google scraper does not. Used by keyword mode when SERPAPI_API_KEY is set.
// The `google_ads` engine is used: in tests it returned ads where `google` returned none.

const GOOGLE_DOMAIN: Record<string, string> = { SA: "google.com.sa", AE: "google.ae", EG: "google.com.eg", KW: "google.com.kw", QA: "google.com.qa", BH: "google.com.bh", OM: "google.com.om", JO: "google.jo", TR: "google.com.tr" };
// A city, not the country: SerpApi places a country-wide search at the geographic centre
// (desert in Saudi Arabia), where few ads are served. REM_SERP_LOCATION overrides it.
const LOCATION: Record<string, string> = {
  SA: "Riyadh, Riyadh Province, Saudi Arabia",
  AE: "Dubai, Dubai, United Arab Emirates",
  EG: "Cairo, Cairo Governorate, Egypt",
  KW: "Kuwait",
  QA: "Qatar",
  BH: "Bahrain",
  OM: "Oman",
  JO: "Jordan",
  TR: "Istanbul, Istanbul, Turkey",
};

export class SerpApiClient {
  calls = 0;
  constructor(
    private readonly key: string,
    readonly maxCalls: number,
  ) {}

  can(n = 1): boolean {
    return this.calls + n <= this.maxCalls;
  }

  async serp(keyword: string, locale: Locale = {}): Promise<Serp> {
    const cc = locale.country?.toUpperCase();
    const params: Record<string, string> = { engine: "google_ads", q: keyword };
    if (process.env.REM_SERP_DEVICE) params.device = process.env.REM_SERP_DEVICE;
    if (cc) {
      params.gl = cc.toLowerCase();
      if (GOOGLE_DOMAIN[cc]) params.google_domain = GOOGLE_DOMAIN[cc]!;
      const location = process.env.REM_SERP_LOCATION || LOCATION[cc];
      if (location) params.location = location;
    }
    if (locale.language) params.hl = locale.language.toLowerCase();
    // The key is not part of the cache key, and a failed request never echoes the URL.
    return cached(`serpapi:${JSON.stringify(params)}`, async () => {
      if (!this.can()) throw new Error(`SerpApi call budget (${this.maxCalls}) reached`);
      this.calls++;
      const res = await fetch(`https://serpapi.com/search.json?${new URLSearchParams({ ...params, api_key: this.key })}`, { signal: AbortSignal.timeout(60_000) });
      const json = (await res.json().catch(() => null)) as any;
      if (!res.ok || json?.error) throw new Error(`serpapi: ${json?.error ?? `HTTP ${res.status}`}`);
      recordSpend("serpapi", 1, "searches", "search");
      return normalizeSerpApi(keyword, json);
    });
  }
}

const isGoogleRedirect = (u: string) => /^https?:\/\/(www\.)?(google\.[a-z.]+|googleadservices\.com)\//i.test(u);

/**
 * Where an ad leads. SerpApi's links are often Google click redirects, which would make
 * every advertiser look like google.com. The address is read from the response only:
 * requesting a redirect would register a paid click against the advertiser.
 */
export function adDestination(a: any): string {
  const link = String(a?.link ?? "");
  if (link && !isGoogleRedirect(link)) return link;
  try {
    const adurl = new URL(String(a?.tracking_link ?? "")).searchParams.get("adurl");
    if (adurl && /^https?:\/\//i.test(adurl) && !isGoogleRedirect(adurl)) return adurl;
  } catch {
    // no tracking link: fall back to the address shown on the ad
  }
  const shown = String(a?.displayed_link ?? "").split(/[\s›]/)[0] ?? "";
  return shown ? (/^https?:\/\//i.test(shown) ? shown : `https://${shown}`) : "";
}

/** SerpApi google response → ads (top and bottom blocks) + organic for one keyword. */
export function normalizeSerpApi(keyword: string, json: any): Serp {
  const ads: SerpAd[] = ((json?.ads ?? []) as any[])
    .map((a, i) => ({
      title: String(a?.title ?? ""),
      url: adDestination(a),
      displayedUrl: a?.displayed_link ? String(a.displayed_link) : undefined,
      description: String(a?.description ?? a?.snippet ?? ""),
      position: Number(a?.position ?? i + 1),
    }))
    .filter(a => a.url || a.displayedUrl);
  const organic: SerpOrganic[] = ((json?.organic_results ?? []) as any[])
    .map(o => ({ ...o, link: adDestination(o) }))
    .filter(o => o.link)
    .map((o, i) => ({ title: String(o.title ?? ""), url: String(o.link), description: String(o.snippet ?? ""), position: Number(o.position ?? i + 1) }));
  return { keyword, ads, organic };
}

export function serpApiKeyFromEnv(): string | undefined {
  return process.env.SERPAPI_API_KEY || process.env.SERPAPI_KEY || undefined;
}
