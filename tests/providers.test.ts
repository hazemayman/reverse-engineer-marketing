import { afterEach, describe, expect, it, vi } from "vitest";
import { ApifyClient } from "../src/providers/apify.js";
import { ApifyProvider, normalizeGoogleAds, normalizeSerp } from "../src/providers/apify-provider.js";
import { normalizeSerper } from "../src/providers/serper.js";
import { UnsupportedPathError } from "../src/providers/types.js";
import { buildRivals, classifyDomain, copyPatterns, domainOf, parseKeywordLines, tagCopy } from "../src/keywords.js";

process.env.REM_NO_CACHE = "1";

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
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(serpItems), { status: 201 })));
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
