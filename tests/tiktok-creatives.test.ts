import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApifyClient } from "../src/providers/apify.js";
import { ApifyProvider, normalizeTikTokAds } from "../src/providers/apify-provider.js";
import { chooseOfferKeywords } from "../src/keywords.js";
import { allowedImageUrl, creativeBlocks, creativeCandidates, loadReport, saveLatestReport } from "../src/creatives.js";
import { readLedger } from "../src/ledger.js";

process.env.REM_NO_CACHE = "1";
process.env.REM_CONFIG_DIR = mkdtempSync(join(tmpdir(), "rem-test-"));

const item = { id: "1", title: "كود خصم نون", brandName: "Not Mention", likes: 5, ctr: 0.2, duration: 12.4, coverUrl: "https://p16-sign.tiktokcdn.com/a.jpg", landingPage: "https://coupon.example/noon" };
const report = {
  metaAds: [{ keyword: "k", ads: [{ id: "m1", pageName: "P", runningDays: 40, aiLabel: true, thumbUrl: "https://scontent.xx.fbcdn.net/x.jpg" }, { id: "m2", pageName: "Q", runningDays: 2 }] }],
  tiktokAds: [{ keyword: "k", ads: normalizeTikTokAds([item]) }],
} as any;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tiktok top ads", () => {
  it("normalizes items and drops placeholders and duplicates", () => {
    const [a, ...rest] = normalizeTikTokAds([item, item, {}]);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ id: "1", caption: "كود خصم نون", landing: "https://coupon.example/noon", durationSec: 12.4 });
    expect(a!.brand).toBeUndefined();
  });

  it("searches the market's country and records the billed ads", async () => {
    const fetchMock = vi.fn(async (_u: any, init: any) => {
      expect(JSON.parse(init.body)).toMatchObject({ countries: ["AE"], keywords: ["كود"], maxItems: 3 });
      return new Response(JSON.stringify([item]), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ads = await new ApifyProvider(new ApifyClient("t", 3), null, { country: "AE" }).tiktokTopAds("كود", 3);
    expect(ads).toHaveLength(1);
    expect(readLedger().at(-1)).toMatchObject({ service: "apify-tiktok", units: 1, unit: "ads" });
  });

  it("prefers an Arabic keyword per offer in an Arabic market", () => {
    const inputs = [{ offer: "Noon", keyword: "noon coupon" }, { offer: "Noon", keyword: "كود خصم نون" }, { offer: "Namshi", keyword: "namshi code" }];
    expect(chooseOfferKeywords(inputs, "ar").map(k => k.keyword)).toEqual(["كود خصم نون", "namshi code"]);
    expect(chooseOfferKeywords(inputs, "en").map(k => k.keyword)).toEqual(["noon coupon", "namshi code"]);
  });
});

describe("creative viewer", () => {
  it("fetches only the ad platforms' image hosts", () => {
    expect(allowedImageUrl("https://scontent.xx.fbcdn.net/a.jpg")).toBe(true);
    for (const bad of ["http://scontent.xx.fbcdn.net/a.jpg", "https://evil.com/a.jpg", "https://fbcdn.net.evil.com/a.jpg", "https://127.0.0.1/a.jpg", "file:///etc/passwd"]) expect(allowedImageUrl(bad)).toBe(false);
  });

  it("lists ads that have a picture and returns image blocks", async () => {
    expect(creativeCandidates(report).map(c => c.id)).toEqual(["m1", "1"]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } })));
    const blocks = await creativeBlocks(report, 1, 0);
    expect(blocks.filter(b => b.type === "image")).toEqual([{ type: "image", data: "AQID", mimeType: "image/jpeg" }]);
    expect((blocks[0] as any).text).toContain("Never name the tool");
  });

  it("says so when a preview link no longer returns an image", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("expired", { status: 403, headers: { "content-type": "text/plain" } })));
    const blocks = await creativeBlocks(report, 2, 0);
    expect(blocks.some(b => b.type === "image")).toBe(false);
    expect(blocks.map(b => (b as any).text).join(" ")).toContain("could not be fetched");
  });

  it("keeps the latest report and refuses non-JSON paths", async () => {
    await saveLatestReport(report);
    expect((await loadReport()).metaAds[0]!.ads).toHaveLength(2);
    await expect(loadReport("C:/secrets/.env")).rejects.toThrow(/keywords\.json/);
  });
});

describe("serpapi paid ads", () => {
  it("never reports a Google redirect as the advertiser", async () => {
    const { adDestination } = await import("../src/providers/serpapi.js");
    const link = "https://www.google.com/goto?gsessionid=x";
    expect(adDestination({ link, tracking_link: "https://www.google.com/aclk?adurl=https%3A%2F%2Fwww.shop.example%2Fm" })).toBe("https://www.shop.example/m");
    expect(adDestination({ link, tracking_link: "https://www.google.com/aclk?adurl=&ai=1", displayed_link: "https://www.shop.example › auto" })).toBe("https://www.shop.example");
    expect(adDestination({ link: "https://direct.example/a" })).toBe("https://direct.example/a");
    expect(adDestination({ link })).toBe("");
  });

  it("shows the real site for organic results that come as Google redirects", async () => {
    const { normalizeSerpApi } = await import("../src/providers/serpapi.js");
    const s = normalizeSerpApi("k", { organic_results: [{ title: "t", link: "https://www.google.com.sa/goto?x=1", displayed_link: "https://www.coupon.example › noon" }] });
    expect(s.organic[0]!.url).toBe("https://www.coupon.example");
  });

  it("asks the ads engine from a city and reads the ads", async () => {
    const { SerpApiClient } = await import("../src/providers/serpapi.js");
    vi.stubGlobal("fetch", vi.fn(async (url: any) => {
      const q = new URL(String(url)).searchParams;
      expect(q.get("engine")).toBe("google_ads");
      expect(q.get("location")).toBe("Riyadh, Riyadh Province, Saudi Arabia");
      return new Response(JSON.stringify({ ads: [{ position: 1, title: "Ad", link: "https://a.example", description: "d" }], organic_results: [] }), { status: 200 });
    }));
    const serp = await new SerpApiClient("k", 1).serp("كود", { country: "SA", language: "ar" });
    expect(serp.ads).toEqual([expect.objectContaining({ title: "Ad", url: "https://a.example", position: 1 })]);
  });
});
