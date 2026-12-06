import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApifyClient } from "../src/providers/apify.js";
import { ApifyProvider, normalizeGoogleAds, normalizeSerp } from "../src/providers/apify-provider.js";
import { normalizeSerper } from "../src/providers/serper.js";
import { UnsupportedPathError } from "../src/providers/types.js";
import { buildRivals, classifyDomain, copyPatterns, domainOf, parseKeywordLines, tagCopy } from "../src/keywords.js";

process.env.REM_NO_CACHE = "1";
// Tests must never write to the real spend ledger.
process.env.REM_CONFIG_DIR = mkdtempSync(join(tmpdir(), "rem-test-"));

const serpItems = [
  {
    paidResults: [
      { title: "كود خصم نون 25% موثق 2026", url: "https://www.couponsite.com/noon", displayedUrl: "https://www.couponsite.com", description: "وفر حتى 25% مع كود خصم نون الحصري. شحن مجاني" },
      { title: "Noon: Official Site", url: "https://www.noon.com/saudi-ar/", displayedUrl: "https://www.noon.com", description: "Shop now" },
    ],
    organicResults: [
      { title: "Noon coupon", url: "https://www.couponsite.com/noon", description: "codes", position: 1 },
      { title: "Wiki", url: "https://en.wikipedia.org/wiki/Noon", description: "", position: 2 },
    ],
  },
];

afterEach(() => vi.restoreAllMocks());

describe("apify provider", () => {
  it("maps Ads Transparency items to the shape paid.ts reads", () => {
    const out = normalizeGoogleAds([{ creativeId: "CR1", advertiserName: "Acme", format: "TEXT", firstShown: "2026-01-01T00:00:00Z", lastShown: "2026-06-01T00:00:00Z", shownForDays: 151, adUrl: "https://x", adHeadline: "Acme 20% off", adDescription: "d" }, { junk: true }]);
    expect(out.number_of_ads_estimate).toBe(1);
    expect(out.ads[0]).toMatchObject({ creativeId: "CR1", advertiserName: "Acme", headline: "Acme 20% off", shownForDays: 151 });
  });

  it("splits Apify Google results into paid ads and organic", () => {
    const s = normalizeSerp("noon coupon", serpItems);
    expect(s.ads).toHaveLength(2);
    expect(s.organic).toHaveLength(2);
    expect(s.ads[0]!.position).toBe(1);
  });

  it("maps Serper to Scrape Creators style rows", () => {
    expect(normalizeSerper({ organic: [{ title: "T", link: "https://a.com", snippet: "S", position: 3 }, { title: "no link" }] })).toEqual([{ title: "T", url: "https://a.com", description: "S", position: 3 }]);
  });

  it("calls the Actor with a bearer token in the header, not the URL", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([{ creativeId: "CR1", adUrl: "https://x", advertiserName: "A" }]), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const p = new ApifyProvider(new ApifyClient("secret-token", 3), null, { country: "sa", language: "ar" });
    const res = await p.get<any>("/v1/google/company/ads", { domain: "noon.com" });
    expect(res.ads).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain("secret-token");
    expect((init.headers as any).authorization).toBe("Bearer secret-token");
    expect(JSON.parse(String(init.body))).toMatchObject({ domains: ["noon.com"], region: "SA" });
    expect(p.spent).toBe(1);
    vi.unstubAllGlobals();
  });

  it("does not spend budget on endpoints it does not map", async () => {
    const p = new ApifyProvider(new ApifyClient("t", 3), null);
    await expect(p.get("/v1/facebook/adLibrary/search/companies", { query: "x" })).rejects.toBeInstanceOf(UnsupportedPathError);
    expect(p.spent).toBe(0);
  });

  it("stops at the run budget", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 201 })));
    const p = new ApifyProvider(new ApifyClient("t", 1), null);
    await p.get("/v1/google/company/ads", { domain: "a.com" });
    await expect(p.get("/v1/google/company/ads", { domain: "b.com" })).rejects.toThrow(/budget/);
    vi.unstubAllGlobals();
  });
});

describe("keyword mode", () => {
  it("tags Arabic and English ad copy", () => {
    const t = tagCopy("كود خصم نون 25% موثق 2026 شحن مجاني");
    expect(t).toMatchObject({ coupon: true, discountPercent: true, trust: true, freshness: true, freeShipping: true });
    expect(tagCopy("Official site").official).toBe(true);
    expect(tagCopy("Shop shoes").coupon).toBe(false);
  });

  it("parses keyword lines with optional offer", () => {
    expect(parseKeywordLines("# c\nnoon coupon\nTrendyol :: ترنديول كود خصم\n\n")).toEqual([{ keyword: "noon coupon" }, { offer: "Trendyol", keyword: "ترنديول كود خصم" }]);
  });

  it("separates the merchant from affiliates and ranks by paid presence", () => {
    expect(domainOf("https://www.Noon.com/x")).toBe("noon.com");
    expect(classifyDomain("noon.com", ["noon"])).toBe("merchant");
    expect(classifyDomain("couponsite.com", ["noon"])).toBe("coupon_affiliate");
    const rivals = buildRivals([{ keyword: "noon coupon", ads: normalizeSerp("k", serpItems).ads, organic: normalizeSerp("k", serpItems).organic }], [{ keyword: "noon coupon", offer: "noon" }]);
    expect(rivals[0]!.domain).toBe("couponsite.com");
    expect(rivals.find(r => r.domain === "noon.com")!.role).toBe("merchant");
    expect(rivals.some(r => r.domain.includes("wikipedia"))).toBe(false);
    expect(copyPatterns(rivals).find(p => p.tag === "coupon")!.ads).toBe(1);
  });
});

describe("gulf affiliate network tags", () => {
  it("recognizes network links in a page", async () => {
    const { detectTags } = await import("../src/sources/tracking.js");
    const tags = detectTags('<a href="https://track.arabyads.com/click?o=1">Noon</a><a href="https://ad.admitad.com/g/x/">x</a>');
    expect(tags.map((t: any) => t.id)).toEqual(expect.arrayContaining(["arabyads", "admitad"]));
  });
});

describe("analyzeKeywords (network mocked)", () => {
  it("reads results pages, ranks rivals and renders a report", async () => {
    process.env.APIFY_TOKEN = "t";
    const paidRows = [{ recordType: "ad", query: "noon coupon", advertiser: "Coupon Site", advertiserDomain: "couponsite.com", title: "كود خصم نون 25% موثق 2026", description: "وفر الآن. شحن مجاني", finalUrl: "https://www.couponsite.com/noon", position: "top", rankInBlock: 1 }];
    vi.stubGlobal("fetch", vi.fn(async (url: any) => new Response(JSON.stringify(String(url).includes("khadinakbar") ? paidRows : serpItems), { status: 201 })));
    const { analyzeKeywords, renderKeywordReport } = await import("../src/keywords.js");
    const { report } = await analyzeKeywords([{ keyword: "noon coupon", offer: "noon" }], { top: 0, locale: { country: "SA", language: "ar" } });
    expect(report.rivals[0]!.domain).toBe("couponsite.com");
    expect(report.copyPatterns.length).toBeGreaterThan(0);
    const md = renderKeywordReport(report);
    expect(md).toContain("couponsite.com");
    expect(md).toContain("Conversion is not public");
    vi.unstubAllGlobals();
    delete process.env.APIFY_TOKEN;
  });
});

describe("merchant ads grouping", () => {
  it("separates the merchant's own account from other advertisers", async () => {
    const { groupAdvertisers, merchantDomains, classifyDomain } = await import("../src/keywords.js");
    const g = groupAdvertisers("noon.com", [
      { advertiserName: "NOON E COMMERCE LLC", shownForDays: 40 },
      { advertiserName: "Coupon Co", advertiserCountry: "SA", shownForDays: 120, headline: "كود خصم نون 20%", format: "TEXT" },
      { advertiserName: "Coupon Co", shownForDays: 30 },
    ]);
    expect(g.ownAds).toBe(1);
    expect(g.others).toHaveLength(1);
    expect(g.others[0]).toMatchObject({ name: "Coupon Co", ads: 2, longestDays: 120, country: "SA" });
    expect(classifyDomain("couponnoon.com", ["noon"])).toBe("coupon_affiliate");
    expect(merchantDomains([{ domain: "noon.com", role: "merchant" } as any, { domain: "ar.noon.com", role: "merchant" } as any, { domain: "x.com", role: "coupon_affiliate" } as any], 5)).toEqual(["noon.com"]);
  });
});

describe("serpapi", () => {
  it("maps ads and organic results", async () => {
    const { normalizeSerpApi, SerpApiClient } = await import("../src/providers/serpapi.js");
    const s = normalizeSerpApi("k", { ads: [{ position: 1, block_position: "top", title: "كود خصم نون", link: "https://c.example/x", displayed_link: "c.example", description: "25% off" }, { title: "no url" }], organic_results: [{ position: 1, title: "T", link: "https://a.com", snippet: "S" }] });
    expect(s.ads).toHaveLength(1);
    expect(s.ads[0]).toMatchObject({ title: "كود خصم نون", url: "https://c.example/x", position: 1 });
    expect(s.organic[0]).toMatchObject({ url: "https://a.com", description: "S" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ads: [], organic_results: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await new SerpApiClient("k-123", 2).serp("noon", { country: "sa", language: "ar" });
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toContain("gl=sa");
    expect(url).toContain("google_domain=google.com.sa");
    expect(url).toContain("location=Saudi+Arabia");
    vi.unstubAllGlobals();
  });
  it("never echoes the key in an error", async () => {
    const { SerpApiClient } = await import("../src/providers/serpapi.js");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Invalid API key" }), { status: 401 })));
    await expect(new SerpApiClient("secret-key-xyz", 1).serp("q2")).rejects.toThrow(/Invalid API key/);
    vi.unstubAllGlobals();
  });
});

describe("spend ledger", () => {
  it("records billed calls only and totals them", async () => {
    const { recordSpend, readLedger, totals, formatTotals } = await import("../src/ledger.js");
    const base = totals(readLedger());
    recordSpend("apify", 1, "runs", "x");
    recordSpend("apify", 1, "runs", "y");
    recordSpend("serper", 2, "credits");
    const t = totals(readLedger());
    expect(t.apify!.units - (base.apify?.units ?? 0)).toBe(2);
    expect(t.serper!.units - (base.serper?.units ?? 0)).toBe(2);
    expect(formatTotals({ apify: { units: 2, unit: "runs", calls: 2 } })).toContain("apify: 2 runs");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 201 })));
    const { ApifyClient } = await import("../src/providers/apify.js");
    await new ApifyClient("t", 2).run("a/b", { q: Math.random() });
    expect(totals(readLedger()).apify!.units - (base.apify?.units ?? 0)).toBe(3);
    vi.unstubAllGlobals();
  });
});

describe("paid ads actor", () => {
  it("groups sponsored rows by keyword and keeps block and advertiser", async () => {
    const { normalizePaidAds, ApifyProvider } = await import("../src/providers/apify-provider.js");
    const rows = [
      { recordType: "ad", query: "كود خصم نون", advertiser: "Coupon Co", advertiserDomain: "couponco.com", title: "كود خصم نون 25%", description: "موثق", finalUrl: "https://couponco.com/noon", position: "top", rankInBlock: 1 },
      { recordType: "ad", query: "كود خصم نون", advertiser: "Other", advertiserDomain: "other.com", title: "t", description: "d", finalUrl: "", position: "bottom", rankInBlock: 2 },
      { recordType: "advertiserSummary", query: "كود خصم نون" },
    ];
    const m = normalizePaidAds(rows);
    expect(m.get("كود خصم نون")).toHaveLength(2);
    expect(m.get("كود خصم نون")![0]).toMatchObject({ url: "https://couponco.com/noon", block: "top", position: 1, advertiser: "Coupon Co" });
    expect(m.get("كود خصم نون")![1]).toMatchObject({ block: "bottom", position: 102 });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(rows), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const { ApifyClient } = await import("../src/providers/apify.js");
    const got = await new ApifyProvider(new ApifyClient("t", 5), null, { country: "AE", language: "ar" }).paidAds(["كود خصم نون"]);
    await expect(new ApifyProvider(new ApifyClient("t", 5), null, { country: "SA" }).paidAds(["x"])).rejects.toThrow(/does not support country SA/);
    expect(got.get("كود خصم نون")).toHaveLength(2);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as any)[1].body));
    expect(body).toMatchObject({ queries: ["كود خصم نون"], countryCode: "ae", languageCode: "ar" });
    vi.unstubAllGlobals();
  });
});

describe("markets", () => {
  it("parses one or several markets with optional per-market language", async () => {
    const { parseMarkets } = await import("../src/keywords.js");
    expect(parseMarkets("sa,ae", "ar")).toEqual([{ country: "SA", language: "ar" }, { country: "AE", language: "ar" }]);
    expect(parseMarkets("SA:ar,AE:en", undefined)).toEqual([{ country: "SA", language: "ar" }, { country: "AE", language: "en" }]);
    expect(parseMarkets(undefined, "AR")).toEqual([{ country: undefined, language: "ar" }]);
  });
});
