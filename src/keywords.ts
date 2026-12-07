// Keyword mode: for the search terms an offer sells on, see who actually wins the
// Google results page (paid ads on top, organic below), then tear down each rival.
// Built for coupon / offer affiliate arbitrage: bid on a merchant or coupon keyword,
// send the click to a coupon or landing page, earn a commission per order.
import { ApifyClient, apifyTokenFromEnv } from "./providers/apify.js";
import { ApifyProvider, metaRunDays, type Serp, type TikTokAd } from "./providers/apify-provider.js";
import { SerpApiClient, serpApiKeyFromEnv } from "./providers/serpapi.js";
import { reverseEngineer, type EvidenceBundle } from "./index.js";
import type { Locale } from "./providers/types.js";
import { describeCreative, readCreatives, visionKeyFromEnv, type CreativeRead } from "./vision.js";
import { formatBalances, formatTotals, readBalances, readLedger, totals, type Balances, type Totals } from "./ledger.js";

export interface KeywordInput {
  keyword: string;
  /** The merchant / offer this keyword sells (used to tell the merchant apart from affiliates). */
  offer?: string;
}

export interface KeywordOptions {
  locale?: Locale;
  /** How many rival domains get a full teardown (0 = SERP only). Default 5. */
  top?: number;
  /** Apify run budget for the SERP lookups (one run per keyword). At least the number of keywords. */
  maxSerpRuns?: number;
  /** Read the paid ads on each results page (default true). */
  paidAds?: boolean;
  /** Merchant domains to look up in Ads Transparency (one Apify run each). Default 12, 0 = skip. */
  merchantAds?: number;
  /** Meta Ad Library: ads read per keyword (billed per ad, about 0.006 USD). 0 / unset = skip. */
  meta?: number;
  /** How many keywords get a Meta search. Default: the first keyword of each offer, at most 12. */
  metaKeywords?: number;
  /** TikTok Top Ads read per keyword (billed per ad, about 0.0023 USD). 0 / unset = skip. */
  tiktok?: number;
  /** Ads whose preview image Claude looks at to label the creative style. Default 12, 0 = skip. */
  creatives?: number;
  /** Results pages read in parallel. Default 3. */
  concurrency?: number;
  /** REM credit budget per rival teardown. */
  maxCredits?: number;
  log?: (msg: string) => void;
}

export type Role = "merchant" | "coupon_affiliate" | "marketplace_or_other";

export interface CopyTags {
  coupon: boolean;
  discountPercent: boolean;
  trust: boolean;
  freshness: boolean;
  official: boolean;
  freeShipping: boolean;
  urgency: boolean;
}

export interface RivalAd {
  keyword: string;
  position: number;
  title: string;
  description: string;
  displayedUrl?: string;
  tags: string[];
}

export interface Rival {
  domain: string;
  role: Role;
  /** Keywords where the domain ran a paid ad / ranked organically. */
  adKeywords: string[];
  organicKeywords: string[];
  bestAdPosition?: number;
  bestOrganicPosition?: number;
  ads: RivalAd[];
  score: number;
  teardown?: RivalTeardown;
}

export interface RivalTeardown {
  runId: string;
  brand: string;
  provider: string | null;
  /** Evidence titles that matter for copying the model: funnel, tracking/affiliate stack, SEO, Google ads. */
  findings: { id: string; source: string; title: string }[];
  googleAds?: { estimate?: number; shownLast30d?: number; advertisers?: Record<string, number>; sample?: any[] };
  unknowns: { channel: string; reason: string }[];
}

/** Advertiser accounts running Google ads that point at a merchant's domain (Ads Transparency). */
export interface MerchantAds {
  domain: string;
  /** Ads from the merchant's own account(s). */
  ownAds: number;
  totalAds: number;
  /** Everyone else: direct-linking affiliates, agencies and resellers. */
  others: {
    name: string;
    country?: string;
    ads: number;
    longestDays: number;
    sample: { headline?: string; description?: string; days?: number; format?: string; url?: string }[];
  }[];
  error?: string;
}

/** One Meta (Facebook / Instagram) ad found for a keyword. */
export interface MetaAdView {
  id: string;
  pageId: string;
  pageName: string;
  active: boolean;
  runningDays: number;
  started?: string;
  format?: string;
  platforms: string[];
  headline?: string;
  body?: string;
  cta?: string;
  landing?: string;
  videoUrl?: string;
  thumbUrl?: string;
  /** Meta's own "made with AI" label: a fact, unlike the visual read below. */
  aiLabel: boolean;
  variants: number;
  url: string;
  creative?: CreativeRead;
}

export interface TikTokKeywordResult {
  keyword: string;
  offer?: string;
  ads: (TikTokAd & { creative?: CreativeRead })[];
  error?: string;
}

export interface MetaKeywordResult {
  keyword: string;
  offer?: string;
  ads: MetaAdView[];
  error?: string;
}

export interface MetaAdvertiser {
  pageName: string;
  pageId: string;
  ads: number;
  activeAds: number;
  longestDays: number;
  formats: Record<string, number>;
  landings: string[];
  videoShare: number;
  aiLabeled: number;
  /** Their longest-running ad copy, the closest proxy for a winner. */
  topCopy: string[];
}

export interface KeywordReport {
  generatedAt: string;
  locale: Locale;
  keywords: Serp[];
  rivals: Rival[];
  copyPatterns: { tag: string; ads: number; share: number }[];
  /** Who advertises on each merchant's domain, from Google Ads Transparency. */
  merchantAds: MerchantAds[];
  /** What the other advertisers' ad text promises (only ads whose text Google exposes). */
  merchantCopyPatterns: { tag: string; ads: number; share: number }[];
  longestRunning: { domain: string; advertiser?: string; days: number; headline?: string; url?: string }[];
  /** Meta ads found per keyword (only when asked for). */
  metaAds: MetaKeywordResult[];
  metaAdvertisers: MetaAdvertiser[];
  metaCopyPatterns: { tag: string; ads: number; share: number }[];
  /** TikTok Top Ads found per keyword (only when asked for). */
  tiktokAds: TikTokKeywordResult[];
  tiktokCopyPatterns: { tag: string; ads: number; share: number }[];
  /** Creative styles Claude read from ad preview images, with how many ads had each. */
  creativeStyles: { style: string; ads: number; share: number }[];
  notes: string[];
  /** What this run billed (from the ledger) and the account balances before and after. */
  spend?: { totals: Totals; before: Balances; after: Balances };
}

// Google, social and reference sites rank for everything and are not competitors.
const IGNORE = /(^|\.)(google|youtube|facebook|instagram|tiktok|x|twitter|linkedin|pinterest|reddit|wikipedia|wikihow|quora|apple|play\.google|snapchat|t\.me|telegram|whatsapp)\.[a-z.]+$/i;

export function domainOf(url: string): string | null {
  try {
    return new URL(/^https?:/i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

/** Registrable-ish label: "ar.noon.com" → "noon", "coupons.co.uk" → "coupons". */
function labelOf(domain: string): string {
  const parts = domain.split(".");
  const second = parts.length > 2 && /^(co|com|org|net|gov|edu)$/.test(parts[parts.length - 2]!);
  return parts[parts.length - (second ? 3 : 2)] ?? parts[0]!;
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const RE = {
  coupon: /coupon|promo ?code|discount code|voucher|deal|كود\s?خصم|كوبون|كوبونات|برومو|قسيمة|اكواد|أكواد/i,
  discountPercent: /\d{1,3}\s?(%|٪)|[٠-٩]{1,3}\s?(%|٪)|(?:خصم|off)\s?\d{1,3}/i,
  trust: /verified|working|tested|guaranteed|exclusive|موثق|مجرب|شغال|فعال|مضمون|حصري/i,
  freshness: /\b20(2[4-9]|3\d)\b|today|updated|اليوم|محدث|[٢2][٠0][٢2][٤-٩4-9]/i,
  official: /official|الرسمي|رسمي|الموقع الرسمي/i,
  freeShipping: /free (shipping|delivery)|شحن مجاني|توصيل مجاني/i,
  urgency: /limited|hurry|ends (today|soon)|last chance|اخر فرصة|آخر فرصة|لفترة محدودة|عرض محدود/i,
} satisfies Record<keyof CopyTags, RegExp>;

/** What an ad's words promise (English + Arabic). Deterministic, no LLM. */
export function tagCopy(text: string): CopyTags {
  return Object.fromEntries((Object.keys(RE) as (keyof CopyTags)[]).map(k => [k, RE[k].test(text)])) as unknown as CopyTags;
}

const tagList = (t: CopyTags) => (Object.keys(t) as (keyof CopyTags)[]).filter(k => t[k]);

/** `keyword` or `offer :: keyword` per line; blank lines and `#` comments ignored. */
export function parseKeywordLines(text: string): KeywordInput[] {
  const out: KeywordInput[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [a, b] = line.split(/\s*::\s*/);
    if (b) out.push({ offer: a!.trim(), keyword: b.trim() });
    else out.push({ keyword: a!.trim() });
  }
  return out;
}

/** "help.namshi.com" → "namshi.com", "en-sa.crocsgulf.com" → "crocsgulf.com". */
export function apexOf(domain: string): string {
  const parts = domain.split(".");
  const second = parts.length > 2 && /^(co|com|org|net|gov|edu)$/.test(parts[parts.length - 2]!);
  return parts.slice(-(second ? 3 : 2)).join(".");
}

const COUPON_WORDS = /coupon|code|deal|offer|promo|voucher|saving|discount|cashback|kobon|kod|e5smley|wafer|waffer|khasm|كود|كوبون|خصم|عروض/i;

/** "SA,AE" or "SA:ar,AE:en" → markets; a bare --language applies to every market without its own. */
export function parseMarkets(country: string | undefined, language: string | undefined): { country?: string; language?: string }[] {
  if (!country) return [{ country: undefined, language: language?.toLowerCase() }];
  return country
    .split(",")
    .map(t => t.trim())
    .filter(Boolean)
    .map(t => {
      const [c, l] = t.split(":");
      return { country: c!.toUpperCase(), language: (l ?? language)?.toLowerCase() };
    });
}

export function classifyDomain(domain: string, offers: string[]): Role {
  // A coupon site that carries the brand name ("couponnoon.com") is an affiliate, not the merchant.
  if (COUPON_WORDS.test(domain)) return "coupon_affiliate";
  const label = norm(labelOf(domain));
  if (offers.some(o => o.length >= 3 && (label === o || label.includes(o) || o.includes(label)) && label.length >= 3)) return "merchant";
  return "coupon_affiliate";
}

export function buildRivals(serps: Serp[], inputs: KeywordInput[]): Rival[] {
  const offerOf = new Map(inputs.map(i => [i.keyword, norm(i.offer ?? i.keyword.split(/\s+/)[0] ?? "")]));
  const allOffers = [...new Set([...offerOf.values()].filter(Boolean))];
  const map = new Map<string, Rival>();
  const get = (domain: string): Rival => {
    let r = map.get(domain);
    if (!r) map.set(domain, (r = { domain, role: classifyDomain(domain, allOffers), adKeywords: [], organicKeywords: [], ads: [], score: 0 }));
    return r;
  };
  for (const s of serps) {
    for (const a of s.ads) {
      const d = domainOf(a.url) ?? (a.displayedUrl ? domainOf(a.displayedUrl.split(/[\s›>]/)[0]!) : null);
      if (!d || IGNORE.test(d)) continue;
      const r = get(d);
      if (!r.adKeywords.includes(s.keyword)) r.adKeywords.push(s.keyword);
      r.bestAdPosition = Math.min(r.bestAdPosition ?? 99, a.position);
      r.ads.push({ keyword: s.keyword, position: a.position, title: a.title, description: a.description, displayedUrl: a.displayedUrl, tags: tagList(tagCopy(`${a.title} ${a.description}`)) });
    }
    for (const o of s.organic) {
      const d = domainOf(o.url);
      if (!d || IGNORE.test(d)) continue;
      const r = get(d);
      if (!r.organicKeywords.includes(s.keyword)) r.organicKeywords.push(s.keyword);
      r.bestOrganicPosition = Math.min(r.bestOrganicPosition ?? 99, o.position);
    }
  }
  for (const r of map.values()) r.score = r.adKeywords.length * 3 + r.organicKeywords.length + (r.bestAdPosition === 1 ? 2 : 0);
  return [...map.values()].sort((a, b) => b.score - a.score);
}

export function copyPatterns(rivals: Rival[]): KeywordReport["copyPatterns"] {
  const ads = rivals.filter(r => r.role !== "merchant").flatMap(r => r.ads);
  const counts = new Map<string, number>();
  for (const a of ads) for (const t of a.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].map(([tag, n]) => ({ tag, ads: n, share: ads.length ? Math.round((n / ads.length) * 100) / 100 : 0 })).sort((a, b) => b.ads - a.ads);
}

const TEARDOWN_SOURCES = new Set(["website", "tracking", "seo", "google_ads", "affiliate"]);

function summarize(bundle: EvidenceBundle, runId: string): RivalTeardown {
  const g = bundle.evidence.find(e => e.source === "google_ads");
  const gd = (g?.data ?? {}) as any;
  return {
    runId,
    brand: bundle.brand,
    provider: bundle.credits.provider ?? null,
    findings: bundle.evidence.filter(e => TEARDOWN_SOURCES.has(e.source)).map(e => ({ id: e.id, source: e.source, title: e.title })),
    googleAds: g ? { estimate: gd.estimate, shownLast30d: gd.shownLast30d, advertisers: gd.advertisers, sample: gd.sample } : undefined,
    unknowns: bundle.unknowns.map(u => ({ channel: String(u.channel), reason: u.reason })),
  };
}

function tallyTags(tagSets: string[][]): { tag: string; ads: number; share: number }[] {
  const counts = new Map<string, number>();
  for (const tags of tagSets) for (const t of tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].map(([tag, n]) => ({ tag, ads: n, share: tagSets.length ? Math.round((n / tagSets.length) * 100) / 100 : 0 })).sort((a, b) => b.ads - a.ads);
}

/** Merchant domains seen in the results, most visible first, one per brand label. */
export function merchantDomains(rivals: Rival[], max: number): string[] {
  if (max <= 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  // Shortest name first: "noon" is the merchant, "noonmisr" is someone borrowing its name.
  const merchants = rivals.filter(r => r.role === "merchant").sort((a, b) => labelOf(a.domain).length - labelOf(b.domain).length);
  for (const r of merchants) {
    const label = norm(labelOf(r.domain));
    if (seen.has(label)) continue;
    seen.add(label);
    out.push(apexOf(r.domain));
    if (out.length >= max) break;
  }
  return out;
}

async function collectMerchantAds(provider: ApifyProvider, rivals: Rival[], max: number, log: (m: string) => void): Promise<MerchantAds[]> {
  const out: MerchantAds[] = [];
  const domains = merchantDomains(rivals, max);
  for (const [i, domain] of domains.entries()) {
    log(`→ Google ads pointing at ${domain} ${i + 1}/${domains.length}`);
    try {
      const res = await provider.get<{ ads: any[] }>("/v1/google/company/ads", { domain });
      out.push(groupAdvertisers(domain, res?.ads ?? []));
    } catch (err) {
      out.push({ domain, ownAds: 0, totalAds: 0, others: [], error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

export function groupAdvertisers(domain: string, ads: any[]): MerchantAds {
  const label = norm(labelOf(domain));
  const isOwn = (name: string) => {
    const n = norm(name);
    return n.length >= 3 && label.length >= 3 && (n.includes(label) || label.includes(n));
  };
  const by = new Map<string, MerchantAds["others"][number]>();
  let own = 0;
  for (const a of ads) {
    const name = String(a.advertiserName ?? "unknown");
    if (isOwn(name)) {
      own++;
      continue;
    }
    let o = by.get(name);
    if (!o) by.set(name, (o = { name, country: a.advertiserCountry, ads: 0, longestDays: 0, sample: [] }));
    o.ads++;
    o.longestDays = Math.max(o.longestDays, Number(a.shownForDays ?? 0));
    if (o.sample.length < 3) o.sample.push({ headline: a.headline, description: a.description, days: a.shownForDays, format: a.format, url: a.adUrl });
  }
  return { domain, ownAds: own, totalAds: ads.length, others: [...by.values()].sort((a, b) => b.longestDays - a.longestDays || b.ads - a.ads) };
}

const META_USD_PER_AD = 0.0058;
const TIKTOK_USD_PER_AD = 0.0023;

/** Scrape Creators-shaped Meta ad → the compact view the report uses. */
export function metaAdView(a: any): MetaAdView {
  const s = a.snapshot ?? {};
  const card = (s.cards ?? [])[0] ?? {};
  const video = (s.videos ?? [])[0] ?? (card.video_hd_url || card.video_sd_url ? card : undefined);
  const image = (s.images ?? [])[0] ?? card;
  const thumb = video?.video_preview_image_url ?? image?.original_image_url ?? image?.resized_image_url ?? undefined;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 400) : undefined);
  return {
    id: String(a.ad_archive_id),
    pageId: String(a.page_id ?? ""),
    pageName: String(a.page_name ?? ""),
    active: Boolean(a.is_active),
    runningDays: metaRunDays(a),
    started: a.start_date_string?.slice(0, 10),
    format: s.display_format,
    platforms: (a.publisher_platform ?? []) as string[],
    headline: text(s.title ?? card.title),
    body: text(s.body?.text ?? card.body),
    cta: s.cta_text ?? card.cta_text ?? undefined,
    landing: s.link_url ?? card.link_url ?? undefined,
    videoUrl: video?.video_hd_url ?? video?.video_sd_url ?? undefined,
    thumbUrl: thumb,
    aiLabel: Boolean(a.ai_label),
    variants: Number(a.collation_count ?? 1),
    url: String(a.url ?? ""),
  };
}

export function groupMetaAdvertisers(results: MetaKeywordResult[]): MetaAdvertiser[] {
  const byPage = new Map<string, MetaAdView[]>();
  for (const r of results) for (const a of r.ads) byPage.set(a.pageId || a.pageName, [...(byPage.get(a.pageId || a.pageName) ?? []), a]);
  const out: MetaAdvertiser[] = [];
  for (const [, ads] of byPage) {
    const uniq = [...new Map(ads.map(a => [a.id, a])).values()].sort((x, y) => y.runningDays - x.runningDays);
    const formats: Record<string, number> = {};
    for (const a of uniq) if (a.format) formats[a.format] = (formats[a.format] ?? 0) + 1;
    out.push({
      pageName: uniq[0]!.pageName,
      pageId: uniq[0]!.pageId,
      ads: uniq.length,
      activeAds: uniq.filter(a => a.active).length,
      longestDays: uniq[0]!.runningDays,
      formats,
      landings: [...new Set(uniq.map(a => (a.landing ? domainOf(a.landing) : null)).filter(Boolean) as string[])].slice(0, 4),
      videoShare: uniq.filter(a => a.videoUrl).length / uniq.length,
      aiLabeled: uniq.filter(a => a.aiLabel).length,
      topCopy: uniq.map(a => a.body ?? a.headline).filter(Boolean).slice(0, 2) as string[],
    });
  }
  return out.sort((a, b) => b.longestDays - a.longestDays || b.ads - a.ads);
}

/**
 * One keyword per offer for the paid social searches. In an Arabic market the first Arabic
 * keyword is preferred: English ones return little or nothing on TikTok in the Gulf.
 */
export function chooseOfferKeywords(inputs: KeywordInput[], language?: string): KeywordInput[] {
  const byOffer = new Map<string, KeywordInput[]>();
  for (const k of inputs) {
    const key = (k.offer ?? k.keyword).toLowerCase();
    byOffer.set(key, [...(byOffer.get(key) ?? []), k]);
  }
  const arabic = /[\u0600-\u06FF]/;
  return [...byOffer.values()].map(ks => (language?.toLowerCase() === "ar" ? ks.find(k => arabic.test(k.keyword)) : undefined) ?? ks[0]!);
}

/** TikTok Top Ads for the chosen keywords, capped by what the Apify account can still pay for. */
async function collectTikTokAds(provider: ApifyProvider, chosen: KeywordInput[], perKeyword: number, maxKeywords: number, remainingUsd: number | undefined, log: (m: string) => void): Promise<TikTokKeywordResult[]> {
  let n = Math.min(chosen.length, maxKeywords);
  const each = perKeyword * TIKTOK_USD_PER_AD;
  if (remainingUsd != null) n = Math.min(n, Math.max(0, Math.floor((remainingUsd - 0.5) / each)));
  if (n < chosen.length) log(`→ TikTok: ${n} of ${chosen.length} keywords (about ${each.toFixed(3)} USD each)`);
  const out: TikTokKeywordResult[] = [];
  for (const [i, k] of chosen.slice(0, n).entries()) {
    log(`→ TikTok top ads ${i + 1}/${n}: ${k.keyword}`);
    try {
      out.push({ keyword: k.keyword, offer: k.offer, ads: await provider.tiktokTopAds(k.keyword, perKeyword) });
    } catch (err) {
      out.push({ keyword: k.keyword, offer: k.offer, ads: [], error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/** One Meta Ad Library search per chosen keyword, capped by what the Apify account can still pay for. */
async function collectMetaAds(provider: ApifyProvider, chosen: KeywordInput[], perKeyword: number, maxKeywords: number | undefined, remainingUsd: number | undefined, log: (m: string) => void): Promise<MetaKeywordResult[]> {
  let n = Math.min(chosen.length, maxKeywords ?? 12);
  const each = perKeyword * META_USD_PER_AD;
  if (remainingUsd != null) n = Math.min(n, Math.max(0, Math.floor((remainingUsd - 0.5) / each)));
  if (n < chosen.length) log(`→ Meta: ${n} of ${chosen.length} keywords fit the budget (about ${each.toFixed(3)} USD each)`);
  const out: MetaKeywordResult[] = [];
  let i = 0;
  for (const k of chosen.slice(0, n)) {
    log(`→ Meta ads ${++i}/${n}: ${k.keyword}`);
    try {
      const ads = await provider.metaKeywordAds(k.keyword, perKeyword);
      out.push({ keyword: k.keyword, offer: k.offer, ads: ads.map(metaAdView) });
    } catch (err) {
      out.push({ keyword: k.keyword, offer: k.offer, ads: [], error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

export async function analyzeKeywords(inputs: KeywordInput[], opts: KeywordOptions = {}): Promise<{ report: KeywordReport; bundles: Map<string, EvidenceBundle> }> {
  const log = opts.log ?? (() => {});
  const startedAt = new Date().toISOString();
  const before = await readBalances();
  if (before.apify && before.apify.limitUsd - before.apify.usedUsd < 0.5) {
    const used = `${before.apify.usedUsd.toFixed(2)} of ${before.apify.limitUsd.toFixed(2)} USD`;
    throw new Error(`Apify monthly limit almost reached (${used} used). Raise the limit in the Apify console or wait for the reset${before.apify.cycleEnds ? ` on ${before.apify.cycleEnds.slice(0, 10)}` : ""}.`);
  }
  const token = apifyTokenFromEnv();
  if (!token) throw new Error("Keyword mode needs APIFY_TOKEN (live Google results with their paid ads come from Apify's Google Search scraper).");
  if (!inputs.length) throw new Error("No keywords given.");
  const locale: Locale = { country: opts.locale?.country ?? process.env.REM_COUNTRY, language: opts.locale?.language ?? process.env.REM_LANGUAGE };
  // One Apify run per keyword unless told otherwise; the budget always covers the whole list.
  const provider = new ApifyProvider(new ApifyClient(token, Math.max(opts.maxSerpRuns ?? 30, inputs.length) + Math.ceil(inputs.length / 10) + (opts.merchantAds ?? 12) + (opts.top ?? 5) + ((opts.meta ? 1 : 0) + (opts.tiktok ? 1 : 0)) * Math.min(opts.metaKeywords ?? 12, inputs.length) + 5), null, locale);

  const notes: string[] = [];
  // SerpApi shows the paid ads on the page; Apify's Google scraper never does. Prefer it when a key exists.
  const serpApiKey = serpApiKeyFromEnv();
  const serpApi = serpApiKey ? new SerpApiClient(serpApiKey, Math.max(opts.maxSerpRuns ?? 30, inputs.length)) : null;
  const readSerp = (keyword: string) => (serpApi ? serpApi.serp(keyword, locale) : provider.serp(keyword));
  const serps: Serp[] = new Array(inputs.length);
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < inputs.length) {
      const i = next++;
      const k = inputs[i]!;
      try {
        serps[i] = await readSerp(k.keyword);
        log(`✓ ${++done}/${inputs.length} ${k.keyword}: ${serps[i]!.ads.length} ads, ${serps[i]!.organic.length} organic`);
      } catch (err) {
        done++;
        notes.push(`Could not read the results page for "${k.keyword}": ${err instanceof Error ? err.message : err}`);
        log(`! ${done}/${inputs.length} ${k.keyword}: failed`);
      }
    }
  };
  log(`→ reading Google results for ${inputs.length} keywords${locale.country ? ` [${locale.country}${locale.language ? `/${locale.language}` : ""}]` : ""}, ${concurrency} at a time`);
  await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, worker));
  serps.splice(0, serps.length, ...serps.filter(Boolean));
  // Apify's Google scraper never returns ads; a dedicated sponsored-results Actor does (per-ad price).
  if (!serpApi && serps.length && opts.paidAds !== false) {
    log(`→ reading sponsored results for ${serps.length} keywords`);
    try {
      const ads = await provider.paidAds(serps.map(s => s.keyword));
      for (const s of serps) s.ads = ads.get(s.keyword) ?? [];
    } catch (err) {
      notes.push(`Could not read sponsored results: ${err instanceof Error ? err.message : err}`);
    }
  }
  if (!serps.some(s => s.ads.length)) notes.push("No paid ads appeared on any results page. Ads vary by moment and device, so this is not proof nobody bids; run again at another time. The Ads Transparency section is the other view of who pays.");

  const rivals = buildRivals(serps, inputs);
  const merchantAds = await collectMerchantAds(provider, rivals, opts.merchantAds ?? 12, log);
  const merchantCopyPatterns = tallyTags(merchantAds.flatMap(m => m.others.flatMap(o => o.sample)).filter(a => a.headline || a.description).map(a => tagList(tagCopy(`${a.headline ?? ""} ${a.description ?? ""}`))));
  let metaAds: MetaKeywordResult[] = [];
  let tiktokAds: TikTokKeywordResult[] = [];
  let creativeStyles: KeywordReport["creativeStyles"] = [];
  const chosen = chooseOfferKeywords(inputs, locale.language);
  let left = before.apify ? before.apify.limitUsd - before.apify.usedUsd : undefined;
  if (opts.meta && opts.meta > 0) {
    metaAds = await collectMetaAds(provider, chosen, opts.meta, opts.metaKeywords, left, log);
    if (left != null) left -= metaAds.reduce((n, r) => n + r.ads.length, 0) * META_USD_PER_AD;
  }
  if (opts.tiktok && opts.tiktok > 0) tiktokAds = await collectTikTokAds(provider, chosen, opts.tiktok, opts.metaKeywords ?? 12, left, log);
  const wanted = opts.creatives ?? 12;
  const pictured = [...metaAds.flatMap(r => r.ads), ...tiktokAds.flatMap(r => r.ads)].filter(a => a.thumbUrl);
  if (wanted > 0 && pictured.length) {
    if (!visionKeyFromEnv()) notes.push("Creative styles not labelled here: ask Claude through the REM MCP tool view_ad_creatives (uses your Claude plan), or set ANTHROPIC_API_KEY.");
    else {
      const pool = [...new Map(pictured.map(a => [a.id, a])).values()].slice(0, wanted);
      log(`→ looking at ${pool.length} ad preview images`);
      const reads = await readCreatives(pool.map(a => ({ id: a.id, imageUrl: a.thumbUrl! })), { log });
      const byId = new Map(reads.map(r => [r.id, r]));
      for (const a of pictured) a.creative = byId.get(a.id);
      const counts = new Map<string, number>();
      for (const r of reads) counts.set(r.style, (counts.get(r.style) ?? 0) + 1);
      creativeStyles = [...counts].map(([style, ads]) => ({ style, ads, share: ads / reads.length })).sort((a, b) => b.ads - a.ads);
    }
  }
  const tiktokCopyPatterns = tallyTags(tiktokAds.flatMap(r => r.ads).filter(a => a.caption).map(a => tagList(tagCopy(a.caption!))));
  const metaAdvertisers = groupMetaAdvertisers(metaAds);
  const metaCopyPatterns = tallyTags(metaAds.flatMap(r => r.ads).filter(a => a.body || a.headline).map(a => tagList(tagCopy(`${a.headline ?? ""} ${a.body ?? ""}`))));
  const bundles = new Map<string, EvidenceBundle>();
  const top = opts.top ?? 5;
  const targets = rivals.filter(r => r.role !== "merchant").slice(0, top);
  for (const [i, r] of targets.entries()) {
    log(`→ teardown ${i + 1}/${targets.length}: ${r.domain}`);
    try {
      const bundle = await reverseEngineer(r.domain, { only: ["seo", "paid"], maxCredits: opts.maxCredits, locale, log });
      bundles.set(r.domain, bundle);
      r.teardown = summarize(bundle, r.domain);
    } catch (err) {
      notes.push(`Teardown of ${r.domain} failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  const longestRunning = targets
    .flatMap(r => (r.teardown?.googleAds?.sample ?? []).map((a: any) => ({ domain: r.domain, advertiser: a.advertiser, days: Number(a.shownForDays ?? 0), headline: a.headline, url: a.url })))
    .filter(a => a.days > 0)
    .sort((a, b) => b.days - a.days)
    .slice(0, 10);

  const spend = { totals: totals(readLedger(), startedAt), before, after: await readBalances() };
  return { report: { generatedAt: new Date().toISOString(), locale, keywords: serps, rivals, copyPatterns: copyPatterns(rivals), merchantAds, merchantCopyPatterns, longestRunning, metaAds, metaAdvertisers, metaCopyPatterns, tiktokAds, tiktokCopyPatterns, creativeStyles, notes, spend }, bundles };
}

export function renderKeywordReport(r: KeywordReport): string {
  const L: string[] = [];
  const where = r.locale.country ? ` (${r.locale.country}${r.locale.language ? `/${r.locale.language}` : ""})` : "";
  L.push(`# Keyword teardown${where}`, "", `Generated ${r.generatedAt.slice(0, 10)} · ${r.keywords.length} keywords · ${r.rivals.length} domains seen`, "");
  L.push("> Conversion is not public. Everything below is a *proxy*: who pays for the click, how long an ad has kept running, what the page asks for and which trackers it loads. Treat it as a ranked list of hypotheses to test with your own traffic.", "");

  L.push("## Who wins each keyword", "", "| Keyword | Paid ads (domain · position) | Top organic |", "|---|---|---|");
  for (const s of r.keywords) {
    const ads = s.ads.map(a => `${domainOf(a.url) ?? a.url} · ${a.position}`).join("<br>") || "none seen";
    const org = s.organic.slice(0, 3).map(o => domainOf(o.url) ?? o.url).join(", ") || "-";
    L.push(`| ${s.keyword} | ${ads} | ${org} |`);
  }
  L.push("", "## Competitors", "", "| Domain | Role | Paid keywords | Organic keywords | Best ad pos. |", "|---|---|---|---|---|");
  for (const x of r.rivals.slice(0, 25)) L.push(`| ${x.domain} | ${x.role.replace(/_/g, " ")} | ${x.adKeywords.length} | ${x.organicKeywords.length} | ${x.bestAdPosition ?? "-"} |`);

  if (r.copyPatterns.length) {
    L.push("", "## What the ad copy promises (affiliate and non-merchant ads)", "", "| Pattern | Ads | Share |", "|---|---|---|");
    for (const p of r.copyPatterns) L.push(`| ${p.tag} | ${p.ads} | ${Math.round(p.share * 100)}% |`);
  }
  if (r.longestRunning.length) {
    L.push("", "## Longest-running Google ads (the closest public proxy for \"it converts\")", "", "| Days | Domain | Advertiser | Headline |", "|---|---|---|---|");
    for (const a of r.longestRunning) L.push(`| ${a.days} | ${a.domain} | ${a.advertiser ?? "-"} | ${a.headline ?? "-"} |`);
  }

  if (r.merchantAds.length) {
    L.push("", "## Who advertises on each merchant's domain (Google Ads Transparency)", "", "Advertiser accounts other than the merchant's own are direct-linking affiliates, agencies or resellers. Days = how long their longest ad has run.", "");
    for (const m of r.merchantAds) {
      L.push(`### ${m.domain}`, m.error ? `Not read: ${m.error}` : `${m.totalAds} ads sampled, ${m.ownAds} from the merchant itself, ${m.others.length} other advertisers`);
      if (m.others.length) {
        L.push("", "| Advertiser | Country | Ads | Longest (days) | Example copy |", "|---|---|---|---|---|");
        for (const o of m.others.slice(0, 8)) L.push(`| ${o.name} | ${o.country ?? "-"} | ${o.ads} | ${o.longestDays || "-"} | ${(o.sample.find(x => x.headline)?.headline ?? "-").replace(/\|/g, "/")} |`);
      }
      L.push("");
    }
    if (r.merchantCopyPatterns.length) L.push("What their ad text promises:", "", ...r.merchantCopyPatterns.map(p => `- ${p.tag}: ${p.ads} ads (${Math.round(p.share * 100)}%)`), "");
  }

  if (r.metaAds.length) {
    L.push("", "## Meta (Facebook / Instagram) ads on these keywords", "", "Live ads found in the Meta Ad Library for the first keyword of each offer. Running days is the closest public proxy for a profitable ad; the Library shows no spend or conversions. Video preview images are one frame, so the creative read is a guess.", "");
    if (r.metaAdvertisers.length) {
      L.push("| Advertiser | Ads | Live | Longest (days) | Formats | Lands on | Video | Meta AI label |", "|---|---|---|---|---|---|---|---|");
      for (const m of r.metaAdvertisers.slice(0, 15)) L.push(`| ${m.pageName} | ${m.ads} | ${m.activeAds} | ${m.longestDays} | ${Object.entries(m.formats).map(([k, v]) => `${k.toLowerCase()} ${v}`).join(", ") || "-"} | ${m.landings.join(", ") || "-"} | ${Math.round(m.videoShare * 100)}% | ${m.aiLabeled || "-"} |`);
    }
    if (r.creativeStyles.length) L.push("", "Creative styles Claude read from preview images (a guess from one frame; it cannot name the tool that made a video):", "", ...r.creativeStyles.map(c => `- ${c.style.replace(/_/g, " ")}: ${c.ads} ads (${Math.round(c.share * 100)}%)`));
    if (r.metaCopyPatterns.length) L.push("", "What the Meta ad text promises:", "", ...r.metaCopyPatterns.map(p => `- ${p.tag}: ${p.ads} ads (${Math.round(p.share * 100)}%)`));
    for (const k of r.metaAds) {
      L.push("", `### "${k.keyword}"`, k.error ? `Not read: ${k.error}` : `${k.ads.length} ads`);
      for (const a of [...k.ads].sort((x, y) => y.runningDays - x.runningDays).slice(0, 6)) {
        const c = a.creative ? ` · creative: ${describeCreative(a.creative)}` : "";
        L.push(`- **${a.pageName}** · ${a.runningDays}d${a.active ? " live" : " ended"} · ${(a.format ?? "?").toLowerCase()}${a.aiLabel ? " · Meta AI label" : ""}${a.cta ? ` · CTA ${a.cta}` : ""}${c}`, `  - hook: ${(a.body ?? a.headline ?? "-").replace(/\s+/g, " ").slice(0, 200)}`, `  - lands on: ${(a.landing ?? "-").slice(0, 140)}`, `  - media: ${a.videoUrl ? "video" : a.thumbUrl ? "image" : "none"} (direct links are in keywords.json) · [open in Ad Library](${a.url})`);
      }
    }
    L.push("");
  }

  if (r.tiktokAds.length) {
    L.push("", "## TikTok Top Ads on these keywords", "", "TikTok's own selection of well-performing ads (Creative Center), not every ad an advertiser runs, and the keyword match is loose. It shows no start date, spend or conversions. The CTR figure is shown as returned; its scale is not documented.");
    if (r.tiktokCopyPatterns.length) L.push("", "What the captions promise:", "", ...r.tiktokCopyPatterns.map(p => `- ${p.tag}: ${p.ads} ads (${Math.round(p.share * 100)}%)`));
    for (const k of r.tiktokAds) {
      L.push("", `### "${k.keyword}"`, k.error ? `Not read: ${k.error}` : `${k.ads.length} ads`);
      for (const a of k.ads.slice(0, 8)) {
        const facts = [a.brand, a.industry, a.objective, a.likes != null ? `${a.likes} likes` : "", a.ctr != null ? `CTR ${a.ctr}` : "", a.budget ? `budget ${a.budget}` : "", a.durationSec ? `${Math.round(a.durationSec)}s video` : ""].filter(Boolean).join(" · ");
        L.push(`- ${facts}${a.creative ? ` · creative: ${describeCreative(a.creative)}` : ""}`, `  - hook: ${(a.caption ?? "-").replace(/\s+/g, " ").slice(0, 200)}`, `  - lands on: ${(a.landing ?? "-").slice(0, 140)}`);
      }
    }
    L.push("");
  }

  L.push("", "## Live ad copy seen on the results pages", "");
  for (const x of r.rivals.filter(v => v.ads.length).slice(0, 12)) {
    L.push(`### ${x.domain} (${x.role.replace(/_/g, " ")})`);
    for (const a of x.ads.slice(0, 4)) L.push(`- **${a.title}**: ${a.description}${a.tags.length ? ` _[${a.tags.join(", ")}]_` : ""} · keyword "${a.keyword}" · pos ${a.position}`);
    L.push("");
  }

  const torn = r.rivals.filter(x => x.teardown);
  if (torn.length) {
    L.push("## Rival teardowns", "");
    for (const x of torn) {
      const t = x.teardown!;
      L.push(`### ${x.domain}`, `Run \`${t.runId}\` · provider ${t.provider ?? "none"}`, "");
      for (const f of t.findings) L.push(`- [${f.id}] (${f.source}) ${f.title}`);
      if (t.unknowns.length) L.push("", "Not checked:", ...t.unknowns.slice(0, 6).map(u => `- ${u.channel}: ${u.reason}`));
      L.push("");
    }
  }
  if (r.spend) {
    L.push("## Credits spent by this run", "", `- ${formatTotals(r.spend.totals)}`);
    const b = formatBalances(r.spend.after);
    if (b.length) L.push(...b.map(x => `- ${x}`));
    L.push("");
  }
  if (r.notes.length) L.push("## Notes", "", ...r.notes.map(n => `- ${n}`), "");
  return L.join("\n");
}
