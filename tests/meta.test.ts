import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApifyClient } from "../src/providers/apify.js";
import { ApifyProvider, metaLibraryUrl, metaRunDays, normalizeMetaAds } from "../src/providers/apify-provider.js";
import { UnsupportedPathError } from "../src/providers/types.js";
import { groupMetaAdvertisers, metaAdView } from "../src/keywords.js";
import { parseCreativeReply, readCreatives, describeCreative } from "../src/vision.js";
import { readLedger } from "../src/ledger.js";

process.env.REM_NO_CACHE = "1";
process.env.REM_CONFIG_DIR = mkdtempSync(join(tmpdir(), "rem-test-"));

const START = 1_790_000_000; // seconds
const items = [
  {
    adArchiveID: "111",
    pageID: "900",
    pageName: "Coupon Shop",
    isActive: true,
    startDate: START,
    endDate: START + 40 * 86_400,
    startDateFormatted: "2026-09-21T07:00:00.000Z",
    publisherPlatform: ["FACEBOOK", "INSTAGRAM"],
    collationCount: 2,
    containsDigitalCreatedMedia: true,
    snapshot: {
      displayFormat: "VIDEO",
      ctaText: "Shop now",
      linkUrl: "https://shop.example.com/noon?utm_source=meta",
      body: { text: "كود خصم نون 25%" },
      videos: [{ videoHdUrl: "https://cdn.example/v.mp4", videoPreviewImageUrl: "https://cdn.example/p.jpg" }],
      cards: [],
      images: [],
    },
  },
  { adArchiveID: "111", pageName: "dup" },
  {
    adArchiveId: "222",
    pageID: "900",
    pageName: "Coupon Shop",
    isActive: false,
    startDate: START,
    endDate: START + 10 * 86_400,
    snapshot: {
      displayFormat: "CAROUSEL",
      title: " ",
      body: { text: "Coupons" },
      cards: [{ title: "Noon", body: " ", linkUrl: "https://shop.example.com/", originalImageUrl: "https://cdn.example/c.jpg", videoHdUrl: null }],
    },
  },
  {},
];

afterEach(() => vi.restoreAllMocks());

describe("meta ad library mapping", () => {
  it("builds keyword and page URLs with the country", () => {
    const k = metaLibraryUrl({ q: "كود خصم", country: "SA", active: true });
    expect(k).toContain("country=SA");
    expect(k).toContain("active_status=active");
    expect(k).toContain("search_type=keyword_unordered");
    const p = metaLibraryUrl({ pageId: "900", country: "ALL", active: false });
    expect(p).toContain("view_all_page_id=900");
    expect(p).toContain("active_status=all");
    expect(p).not.toContain("q=");
  });

  it("normalizes camelCase items to the Scrape Creators shape, drops duplicates and empty rows", () => {
    const ads = normalizeMetaAds(items);
    expect(ads.map(a => a.ad_archive_id)).toEqual(["111", "222"]);
    expect(ads[0]).toMatchObject({ page_id: "900", page_name: "Coupon Shop", is_active: true, ai_label: true, collation_count: 2 });
    expect(ads[0].snapshot.videos[0]).toMatchObject({ video_hd_url: "https://cdn.example/v.mp4", video_preview_image_url: "https://cdn.example/p.jpg" });
    expect(ads[1].snapshot.cards[0]).toMatchObject({ original_image_url: "https://cdn.example/c.jpg" });
    expect(ads[1].ai_label).toBe(false);
  });

  it("counts running days from now for a live ad and to the end date for a finished one", () => {
    const [live, done] = normalizeMetaAds(items);
    expect(metaRunDays(done)).toBe(10);
    expect(metaRunDays(live, START + 5 * 86_400)).toBe(5);
    expect(metaRunDays({})).toBe(0);
  });

  it("reduces an ad to the report view (media, hook, landing)", () => {
    const [live, car] = normalizeMetaAds(items).map(metaAdView);
    expect(live).toMatchObject({ id: "111", format: "VIDEO", cta: "Shop now", videoUrl: "https://cdn.example/v.mp4", thumbUrl: "https://cdn.example/p.jpg", aiLabel: true, body: "كود خصم نون 25%" });
    expect(car).toMatchObject({ format: "CAROUSEL", thumbUrl: "https://cdn.example/c.jpg", landing: "https://shop.example.com/", videoUrl: undefined });
    expect(car!.headline).toBeUndefined();
  });

  it("groups ads by advertiser page", () => {
    const ads = normalizeMetaAds(items).map(metaAdView);
    const g = groupMetaAdvertisers([{ keyword: "k", ads }, { keyword: "k2", ads: [ads[0]!] }]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ pageName: "Coupon Shop", ads: 2, aiLabeled: 1, videoShare: 0.5 });
    expect(g[0]!.landings).toContain("shop.example.com");
  });
});

describe("meta endpoints on the provider", () => {
  const mk = (rows: any[], enabled = true) => {
    const apify = new ApifyClient("t", 5);
    const run = vi.spyOn(apify, "run").mockImplementation((async (_a: string, _i: unknown, o?: { onBilled?: (n: number) => void }) => {
      o?.onBilled?.(rows.length);
      return rows;
    }) as any);
    const p = new ApifyProvider(apify, null, { country: "SA" });
    p.metaEnabled = enabled;
    return { p, run };
  };

  it("stays off unless enabled, so a generic teardown never spends per-ad money", async () => {
    const { p, run } = mk(items, false);
    await expect(p.get("/v1/facebook/adLibrary/search/companies", { query: "noon" })).rejects.toBeInstanceOf(UnsupportedPathError);
    expect(run).not.toHaveBeenCalled();
  });

  it("answers the page search from one keyword search and records ads in the ledger", async () => {
    const { p, run } = mk(items);
    const res: any = await p.get("/v1/facebook/adLibrary/search/companies", { query: "noon coupon" });
    expect(res.searchResults).toEqual([expect.objectContaining({ page_id: "900", name: "Coupon Shop" })]);
    expect(run.mock.calls[0]![1]).toMatchObject({ startUrls: [{ url: expect.stringContaining("country=SA") }] });
    expect(readLedger().filter(e => e.service === "apify-meta").at(-1)).toMatchObject({ units: 4, unit: "ads" }); // billed per dataset item returned, duplicates and empty rows included
  });

  it("derives ACTIVE and sorted views of a page from one run", async () => {
    const { p, run } = mk(items);
    const all: any = await p.get("/v1/facebook/adLibrary/company/ads", { pageId: "900", status: "ALL", sort_by: "total_impressions" });
    expect(all.results.map((a: any) => a.ad_archive_id)).toEqual(["111", "222"]);
    const active: any = await p.get("/v1/facebook/adLibrary/company/ads", { pageId: "900", status: "ACTIVE" });
    expect(active.results.map((a: any) => a.ad_archive_id)).toEqual(["111"]);
    expect(run.mock.calls[0]![1]).toMatchObject({ startUrls: [{ url: expect.stringContaining("view_all_page_id=900") }] });
  });
});

describe("creative style check", () => {
  it("parses a fenced reply and maps numbers back to ad ids, clamping unknown values", () => {
    const reply = '```json\n[{"n":1,"style":"talking_head_avatar","aiSigns":["static background","too smooth skin"],"aiLikelihood":"high","hook":"woman holds phone","confidence":"medium"},{"n":2,"style":"weird","aiSigns":"x","aiLikelihood":"maybe","hook":"","confidence":"high"},{"n":9,"style":"other"}]\n```';
    const r = parseCreativeReply(reply, ["a", "b"]);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ id: "a", style: "talking_head_avatar", aiLikelihood: "high", confidence: "medium" });
    expect(r[1]).toMatchObject({ id: "b", style: "other", aiSigns: [], aiLikelihood: "low", confidence: "high" });
    expect(parseCreativeReply("no json", ["a"])).toEqual([]);
    expect(parseCreativeReply("[not json]", ["a"])).toEqual([]);
  });

  it("describes a read as a guess and never names a tool", () => {
    const d = describeCreative({ id: "a", style: "talking_head_avatar", aiSigns: ["static background"], aiLikelihood: "medium", hook: "", confidence: "low" });
    expect(d).toContain("talking head avatar");
    expect(d).toContain("a guess");
    expect(d).not.toMatch(/heygen|higgsfield|sora/i);
  });

  it("sends image URLs (no downloads), keeps the key in a header and records tokens", async () => {
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      expect(init.headers["x-api-key"]).toBe("sk-test");
      expect(init.body).not.toContain("sk-test");
      const body = JSON.parse(init.body);
      expect(body.messages[0].content.filter((c: any) => c.type === "image").map((c: any) => c.source.url)).toEqual(["https://cdn.example/1.jpg", "https://cdn.example/2.jpg"]);
      return new Response(JSON.stringify({ content: [{ type: "text", text: '[{"n":1,"style":"real_person_ugc","aiSigns":[],"aiLikelihood":"low","hook":"man shows shoes","confidence":"high"},{"n":2,"style":"studio_product","aiSigns":[],"aiLikelihood":"low","hook":"shoe on white","confidence":"high"}]' }], usage: { input_tokens: 1200, output_tokens: 150 } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const out = await readCreatives([{ id: "x", imageUrl: "https://cdn.example/1.jpg" }, { id: "y", imageUrl: "https://cdn.example/2.jpg" }], { key: "sk-test" });
    vi.unstubAllGlobals();
    expect(out.map(o => o.id)).toEqual(["x", "y"]);
    expect(readLedger().filter(e => e.service === "anthropic").at(-1)).toMatchObject({ units: 1350, unit: "tokens" });
  });

  it("does nothing without a key and reports failures instead of throwing", async () => {
    expect(await readCreatives([{ id: "x", imageUrl: "https://cdn.example/1.jpg" }], { key: "" })).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad image" } }), { status: 400 })));
    const logs: string[] = [];
    const out = await readCreatives([{ id: "x", imageUrl: "https://cdn.example/1.jpg" }], { key: "k", log: m => logs.push(m) });
    vi.unstubAllGlobals();
    expect(out).toEqual([]);
    expect(logs[0]).toContain("bad image");
  });
});
