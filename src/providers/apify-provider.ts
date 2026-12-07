import { ApifyClient } from "./apify.js";
import { recordSpend } from "../ledger.js";
import { SerperClient } from "./serper.js";
import { UnsupportedPathError, type DataProvider, type Locale } from "./types.js";

/** Apify Actors used. Swap with REM_APIFY_* env vars if you prefer another Actor with the same output. */
export const ACTORS = {
  googleSearch: process.env.REM_APIFY_GOOGLE_SEARCH || "apify/google-search-scraper",
  googleAds: process.env.REM_APIFY_GOOGLE_ADS || "scrapesage/google-ads-transparency-scraper",
  /** Live sponsored results per keyword (pay per ad found). The standard Google scraper returns none. */
  paidAds: process.env.REM_APIFY_PAID_ADS || "khadinakbar/google-ads-scraper",
  /** Meta Ad Library (pay per ad, about 0.006 USD). Works for Gulf countries, unlike the Google Actors. */
  metaAds: process.env.REM_APIFY_META_ADS || "apify/facebook-ads-scraper",
  /** TikTok Creative Center "Top Ads" (pay per ad, about 0.0023 USD with details). */
  tiktokAds: process.env.REM_APIFY_TIKTOK_ADS || "automly/tiktok-creative-center-scraper",
};

/** Countries the sponsored-results Actor accepts (its input enum). */
export const PAID_ADS_COUNTRIES = ["us", "gb", "ca", "au", "de", "fr", "es", "it", "nl", "in", "br", "mx", "jp", "ae", "sg", "za"];

export interface SerpAd {
  title: string;
  url: string;
  displayedUrl?: string;
  description: string;
  position: number;
  /** Which sponsored block the ad sat in, when the source says so. */
  block?: "top" | "bottom";
  advertiser?: string;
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
  /**
   * Meta endpoints are billed per ad, so they stay off for the generic teardown path unless
   * asked for (`REM_META=1` or `meta: true`). Keyword mode turns it on with `--meta`.
   */
  metaEnabled = process.env.REM_META === "1";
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
    if (this.metaEnabled && path === "/v1/facebook/adLibrary/search/companies") {
      const ads = await this.metaKeywordAds(String(params.query ?? ""), 10);
      const pages = new Map<string, any>();
      for (const a of ads) if (a.page_id && !pages.has(a.page_id)) pages.set(a.page_id, { page_id: a.page_id, name: a.page_name, page_alias: a.snapshot?.pageProfileUri?.split("/").filter(Boolean).pop(), likes: a.snapshot?.page_like_count });
      return { searchResults: [...pages.values()] } as T;
    }
    if (this.metaEnabled && path === "/v1/facebook/adLibrary/company/ads") {
      // One cached run per page; the ACTIVE and "most shown" views are derived here, not re-bought.
      let results = await this.metaPageAds(String(params.pageId ?? ""));
      if (String(params.status ?? "").toUpperCase() === "ACTIVE") results = results.filter(a => a.is_active);
      // The Ad Library does not expose impressions outside the EU: the longest-running ads stand in.
      if (params.sort_by === "total_impressions") results = [...results].sort((x, y) => metaRunDays(y) - metaRunDays(x));
      return { results, searchResultsCount: results.length } as T;
    }
    throw new UnsupportedPathError("apify", path);
  }

  private metaCountry(): string {
    return (this.locale.country ?? process.env.REM_COUNTRY ?? "ALL").toUpperCase();
  }

  /** Live ads whose text matches a keyword, in a country (Meta Ad Library keyword search). */
  async metaKeywordAds(keyword: string, limit = 10): Promise<any[]> {
    const url = metaLibraryUrl({ q: keyword, country: this.metaCountry(), active: true });
    return this.metaRun(url, limit, `keyword ${keyword}`);
  }

  /** Ads of one Facebook page, newest first, active and ended. */
  async metaPageAds(pageId: string, limit = Number(process.env.REM_META_PAGE_ADS ?? 30)): Promise<any[]> {
    const url = metaLibraryUrl({ pageId, country: this.metaCountry(), active: false });
    return this.metaRun(url, limit, `page ${pageId}`);
  }

  private async metaRun(url: string, limit: number, note: string): Promise<any[]> {
    // The Actor is billed per ad it returns, so the ledger counts ads, not runs.
    const items = await this.apify.run(ACTORS.metaAds, { startUrls: [{ url }], resultsLimit: limit }, { timeoutSecs: 200, limit, onBilled: n => recordSpend("apify-meta", n, "ads", note) });
    return normalizeMetaAds(items);
  }

  /**
   * TikTok's own "Top Ads" selection for a country and keyword. This is a curated set of
   * well-performing ads, not everything an advertiser runs. Arabic keywords find far more
   * in the Gulf than English ones.
   */
  async tiktokTopAds(keyword: string, limit = 10): Promise<TikTokAd[]> {
    const country = (this.locale.country ?? process.env.REM_COUNTRY ?? "SA").toUpperCase();
    const input = { dataType: "ads", countries: [country], keywords: [keyword], period: process.env.REM_TIKTOK_PERIOD ?? "180", sortBy: "for_you", includeDetails: true, maxItems: limit };
    const items = await this.apify.run(ACTORS.tiktokAds, input, { timeoutSecs: 200, limit, onBilled: n => recordSpend("apify-tiktok", n, "ads", `keyword ${keyword}`) });
    return normalizeTikTokAds(items);
  }

  /**
   * Sponsored results for many keywords, a few per Actor run (billed per ad found, not per search).
   * Returns the ads grouped by the keyword that produced them.
   */
  async paidAds(keywords: string[], batch = 10): Promise<Map<string, SerpAd[]>> {
    const cc = (this.locale.country ?? "us").toLowerCase();
    if (!PAID_ADS_COUNTRIES.includes(cc)) throw new Error(`the sponsored-results Actor does not support country ${cc.toUpperCase()}`);
    const out = new Map<string, SerpAd[]>();
    for (let i = 0; i < keywords.length; i += batch) {
      const rows = await this.apify.run(
        ACTORS.paidAds,
        {
          queries: keywords.slice(i, i + batch),
          countryCode: (this.locale.country ?? "us").toLowerCase(),
          languageCode: (this.locale.language ?? "en").toLowerCase(),
          device: "desktop",
          maxAdsPerQuery: Number(process.env.REM_MAX_ADS_PER_QUERY ?? 10),
          maxPagesPerQuery: 1,
          includeBottomAds: true,
        },
        { timeoutSecs: 280 },
      );
      for (const [k, ads] of normalizePaidAds(rows)) out.set(k, [...(out.get(k) ?? []), ...ads]);
    }
    return out;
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

/** khadinakbar/google-ads-scraper rows → sponsored ads per keyword. */
export function normalizePaidAds(rows: any[]): Map<string, SerpAd[]> {
  const out = new Map<string, SerpAd[]>();
  for (const r of rows ?? []) {
    if (r?.recordType && r.recordType !== "ad") continue;
    const url = String(r?.finalUrl || (r?.advertiserDomain ? `https://${r.advertiserDomain}` : "") || "");
    if (!r?.query || !url) continue;
    const block: "top" | "bottom" = r.position === "bottom" ? "bottom" : "top";
    const ads = out.get(String(r.query)) ?? [];
    ads.push({ title: String(r.title ?? ""), url, displayedUrl: r.displayUrl ? String(r.displayUrl) : undefined, description: String(r.description ?? ""), position: (block === "bottom" ? 100 : 0) + Number(r.rankInBlock ?? ads.length + 1), block, advertiser: r.advertiser ? String(r.advertiser) : undefined });
    out.set(String(r.query), ads);
  }
  return out;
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

/** Ad Library search URL (the Actor takes these as start URLs). */
export function metaLibraryUrl(p: { q?: string; pageId?: string; country?: string; active: boolean }): string {
  const qs = new URLSearchParams({ active_status: p.active ? "active" : "all", ad_type: "all", country: p.country ?? "ALL", media_type: "all" });
  if (p.pageId) qs.set("view_all_page_id", p.pageId);
  else {
    qs.set("q", p.q ?? "");
    qs.set("search_type", "keyword_unordered");
  }
  return `https://www.facebook.com/ads/library/?${qs}`;
}

/** Days an ad ran. For a live ad the Library's end date is only "last seen", so now is used. */
export function metaRunDays(a: any, now = Date.now() / 1000): number {
  if (!a?.start_date) return 0;
  const end = a.is_active || !a.end_date ? now : a.end_date;
  return Math.max(1, Math.round((end - a.start_date) / 86_400));
}

/**
 * apify/facebook-ads-scraper items → the snake_case shape `paid.ts` reads from Scrape Creators,
 * plus `ai_label` (Meta's own "made with AI" flag, `containsDigitalCreatedMedia`).
 */
export function normalizeMetaAds(items: any[]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const a of items ?? []) {
    const id = String(a?.adArchiveID ?? a?.adArchiveId ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const s = a.snapshot ?? {};
    const cards = ((s.cards ?? []) as any[]).map(c => ({
      title: c.title?.trim?.() || undefined,
      body: c.body?.trim?.() || undefined,
      link_url: c.linkUrl ?? undefined,
      cta_text: c.ctaText ?? undefined,
      video_hd_url: c.videoHdUrl ?? undefined,
      video_sd_url: c.videoSdUrl ?? undefined,
      video_preview_image_url: c.videoPreviewImageUrl ?? undefined,
      original_image_url: c.originalImageUrl ?? undefined,
      resized_image_url: c.resizedImageUrl ?? undefined,
    }));
    out.push({
      ad_archive_id: id,
      page_id: String(a.pageID ?? a.pageId ?? s.pageId ?? ""),
      page_name: a.pageName ?? s.pageName,
      is_active: Boolean(a.isActive),
      start_date: a.startDate ?? undefined,
      end_date: a.endDate ?? undefined,
      start_date_string: a.startDateFormatted ?? undefined,
      end_date_string: a.endDateFormatted ?? undefined,
      collation_count: a.collationCount ?? 1,
      publisher_platform: (a.publisherPlatform ?? []) as string[],
      ai_label: Boolean(a.containsDigitalCreatedMedia),
      url: `https://www.facebook.com/ads/library/?id=${id}`,
      snapshot: {
        display_format: s.displayFormat,
        title: s.title ?? undefined,
        body: { text: s.body?.text ?? undefined },
        cta_text: s.ctaText ?? undefined,
        link_url: s.linkUrl ?? undefined,
        extra_links: s.extraLinks ?? [],
        page_like_count: s.pageLikeCount ?? undefined,
        pageProfileUri: s.pageProfileUri ?? undefined,
        cards,
        videos: ((s.videos ?? []) as any[]).map(v => ({ video_hd_url: v.videoHdUrl ?? undefined, video_sd_url: v.videoSdUrl ?? undefined, video_preview_image_url: v.videoPreviewImageUrl ?? undefined })),
        images: ((s.images ?? []) as any[]).map(i => ({ original_image_url: i.originalImageUrl ?? undefined, resized_image_url: i.resizedImageUrl ?? undefined })),
      },
    });
  }
  return out;
}

export interface TikTokAd {
  id: string;
  brand?: string;
  caption?: string;
  industry?: string;
  objective?: string;
  likes?: number;
  comments?: number;
  shares?: number;
  /** The "ctr" figure exactly as the Actor returns it; its scale is not documented. */
  ctr?: number;
  budget?: string;
  durationSec?: number;
  videoUrl?: string;
  thumbUrl?: string;
  landing?: string;
}

/** automly/tiktok-creative-center-scraper items → the fields the report uses. */
export function normalizeTikTokAds(items: any[]): TikTokAd[] {
  const seen = new Set<string>();
  const out: TikTokAd[] = [];
  const str = (v: unknown) => (typeof v === "string" && v.trim() && !/^not mention$/i.test(v.trim()) ? v.trim() : undefined);
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  for (const a of items ?? []) {
    const id = String(a?.id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      brand: str(a.brandName),
      caption: str(a.title)?.slice(0, 400),
      industry: str(a.industry),
      objective: str(a.objective),
      likes: num(a.likes),
      comments: num(a.comments),
      shares: num(a.shares),
      ctr: num(a.ctr),
      budget: str(a.budget),
      durationSec: num(a.duration),
      videoUrl: str(a.videoUrl),
      thumbUrl: str(a.coverUrl),
      landing: str(a.landingPage),
    });
  }
  return out;
}
