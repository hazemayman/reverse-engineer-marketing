import { ApifyClient } from "./apify.js";
import { SerperClient } from "./serper.js";
import { UnsupportedPathError, type DataProvider, type Locale } from "./types.js";

/** Apify Actors used. Swap with REM_APIFY_* env vars if you prefer another Actor with the same output. */
export const ACTORS = {
  googleSearch: process.env.REM_APIFY_GOOGLE_SEARCH || "apify/google-search-scraper",
  googleAds: process.env.REM_APIFY_GOOGLE_ADS || "scrapesage/google-ads-transparency-scraper",
};

export interface SerpAd {
  title: string;
  url: string;
  displayedUrl?: string;
  description: string;
  position: number;
}
export interface SerpOrganic {
  title: string;
  url: string;
  description: string;
  position: number;
}
export interface Serp {
  keyword: string;
  ads: SerpAd[];
  organic: SerpOrganic[];
}

/**
 * Answers the Scrape Creators endpoints REM calls using Apify (+ Serper for plain
 * search). Covered today: `/v1/google/search` and `/v1/google/company/ads`, the two
 * the Google Search + Google Ads workflow needs. Everything else throws
 * UnsupportedPathError, which the collectors turn into a "not checked" entry with a
 * manual link. Unsupported paths never spend budget.
 */
export class ApifyProvider implements DataProvider {
  readonly name = "apify";
  constructor(
    readonly apify: ApifyClient,
    readonly serper: SerperClient | null,
    readonly locale: Locale = {},
  ) {}

  get spent(): number {
    return this.apify.runs + (this.serper?.calls ?? 0);
  }
  get budget(): number {
    return this.apify.maxRuns + (this.serper?.maxCalls ?? 0);
  }
  can(n = 1): boolean {
    return this.apify.can(n) || Boolean(this.serper?.can(n));
  }

  async get<T = any>(path: string, params: Record<string, string | number | undefined>): Promise<T | null> {
    if (path === "/v1/google/search") {
      const query = String(params.query ?? "");
      if (this.serper?.can()) return { results: await this.serper.search(query, this.locale) } as T;
      const serp = await this.serp(query);
      return { results: serp.organic } as T;
    }
    if (path === "/v1/google/company/ads") {
      const domain = String(params.domain ?? "");
      const items = await this.apify.run(ACTORS.googleAds, {
        domains: [domain],
        resultType: "ads",
        region: this.locale.country?.toUpperCase() ?? process.env.REM_COUNTRY?.toUpperCase() ?? "US",
        maxAdsPerSearch: Number(process.env.REM_MAX_ADS ?? 60),
        // The copy of Search ads (headline / description) is what a keyword teardown needs.
        includeAdText: true,
        includeDetails: false,
      });
      return normalizeGoogleAds(items) as T;
    }
    throw new UnsupportedPathError("apify", path);
  }

  /** One live Google results page: the paid ads on top and the organic list. */
  async serp(keyword: string): Promise<Serp> {
    const items = await this.apify.run(ACTORS.googleSearch, {
      queries: keyword,
      maxPagesPerQuery: 1,
      resultsPerPage: 10,
      ...(this.locale.country ? { countryCode: this.locale.country.toLowerCase() } : {}),
      ...(this.locale.language ? { languageCode: this.locale.language.toLowerCase() } : {}),
    });
    return normalizeSerp(keyword, items);
  }
}

/** Apify google-search-scraper page items → ads + organic for one keyword. */
export function normalizeSerp(keyword: string, items: any[]): Serp {
  const ads: SerpAd[] = [];
  const organic: SerpOrganic[] = [];
  for (const page of items ?? []) {
    for (const a of (page?.paidResults ?? []) as any[]) {
      const url = String(a?.url ?? a?.displayedUrl ?? "");
      if (url) ads.push({ title: String(a.title ?? ""), url, displayedUrl: a.displayedUrl ? String(a.displayedUrl) : undefined, description: String(a.description ?? ""), position: Number(a.position ?? ads.length + 1) });
    }
    for (const o of (page?.organicResults ?? []) as any[]) {
      if (o?.url) organic.push({ title: String(o.title ?? ""), url: String(o.url), description: String(o.description ?? ""), position: Number(o.position ?? organic.length + 1) });
    }
  }
  return { keyword, ads, organic };
}

/** Ads Transparency Actor items → what paid.ts reads (`{ number_of_ads_estimate, ads }`). */
export function normalizeGoogleAds(items: any[]): { number_of_ads_estimate: number; ads: any[] } {
  const ads = (items ?? [])
    .filter(a => a?.creativeId || a?.adUrl)
    .map(a => ({
      creativeId: a.creativeId,
      advertiserName: a.advertiserName ?? a.advertiserLegalName,
      advertiserId: a.advertiserId,
      advertiserCountry: a.advertiserCountry,
      format: a.format,
      firstShown: a.firstShown,
      lastShown: a.lastShown,
      shownForDays: a.shownForDays,
      adUrl: a.adUrl,
      imageUrl: a.imageUrl ?? a.previewUrl,
      headline: a.adHeadline,
      description: a.adDescription,
      displayUrl: a.adDisplayUrl,
    }));
  return { number_of_ads_estimate: ads.length, ads };
}
