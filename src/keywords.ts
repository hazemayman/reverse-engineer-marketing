// Keyword mode: for the search terms an offer sells on, see who actually wins the
// Google results page (paid ads on top, organic below), then tear down each rival.
// Built for coupon / offer affiliate arbitrage: bid on a merchant or coupon keyword,
// send the click to a coupon or landing page, earn a commission per order.
import { ApifyClient, apifyTokenFromEnv } from "./providers/apify.js";
import { ApifyProvider, type Serp } from "./providers/apify-provider.js";
import { reverseEngineer, type EvidenceBundle } from "./index.js";
import type { Locale } from "./providers/types.js";

export interface KeywordInput {
  keyword: string;
  /** The merchant / offer this keyword sells (used to tell the merchant apart from affiliates). */
  offer?: string;
}

export interface KeywordOptions {
  locale?: Locale;
  /** How many rival domains get a full teardown (0 = SERP only). Default 5. */
  top?: number;
  /** Apify run budget for the SERP lookups (one run per keyword). Default 30. */
  maxSerpRuns?: number;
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

export interface KeywordReport {
  generatedAt: string;
  locale: Locale;
  keywords: Serp[];
  rivals: Rival[];
  copyPatterns: { tag: string; ads: number; share: number }[];
  longestRunning: { domain: string; advertiser?: string; days: number; headline?: string; url?: string }[];
  notes: string[];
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

export function classifyDomain(domain: string, offers: string[]): Role {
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

export async function analyzeKeywords(inputs: KeywordInput[], opts: KeywordOptions = {}): Promise<{ report: KeywordReport; bundles: Map<string, EvidenceBundle> }> {
  const log = opts.log ?? (() => {});
  const token = apifyTokenFromEnv();
  if (!token) throw new Error("Keyword mode needs APIFY_TOKEN (live Google results with their paid ads come from Apify's Google Search scraper).");
  if (!inputs.length) throw new Error("No keywords given.");
  const locale: Locale = { country: opts.locale?.country ?? process.env.REM_COUNTRY, language: opts.locale?.language ?? process.env.REM_LANGUAGE };
  const provider = new ApifyProvider(new ApifyClient(token, opts.maxSerpRuns ?? 30), null, locale);

  const serps: Serp[] = [];
  const notes: string[] = [];
  for (const [i, k] of inputs.entries()) {
    log(`→ Google results ${i + 1}/${inputs.length}: ${k.keyword}${locale.country ? ` [${locale.country}${locale.language ? `/${locale.language}` : ""}]` : ""}`);
    try {
      serps.push(await provider.serp(k.keyword));
    } catch (err) {
      notes.push(`Could not read the results page for "${k.keyword}": ${err instanceof Error ? err.message : err}`);
    }
  }
  if (!serps.some(s => s.ads.length)) notes.push("No paid ads appeared on any results page. Google shows ads inconsistently to scrapers, so absence is not proof nobody bids on these keywords. Re-run at another time or add a country (--country).");

  const rivals = buildRivals(serps, inputs);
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

  return { report: { generatedAt: new Date().toISOString(), locale, keywords: serps, rivals, copyPatterns: copyPatterns(rivals), longestRunning, notes }, bundles };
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
  if (r.notes.length) L.push("## Notes", "", ...r.notes.map(n => `- ${n}`), "");
  return L.join("\n");
}
