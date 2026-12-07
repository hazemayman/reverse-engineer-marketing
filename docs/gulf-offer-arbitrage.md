# Keyword mode for Gulf offer arbitrage (Google Search)

## The model this is built for

You buy Google Search traffic on merchant and coupon keywords ("noon coupon code",
"كود خصم نمشي"), send the click to a coupon page, landing page or a Trendyol product
link, and earn a commission per order from an affiliate network or Trendyol's program.
Markets are mostly Saudi Arabia, the UAE, Egypt and Kuwait, in Arabic and English.
Profit is commission minus ad spend, so what matters about a rival is:

1. **Do they pay for the same keyword**, in which position, with which words.
2. **How long has each ad kept running.** Nobody keeps paying for an ad that loses
   money, so a long run is the best public proxy for a profitable ad.
3. **What the click lands on**: coupon list, single offer page, direct merchant link.
4. **Which network and trackers sit behind the links** (ArabyAds, Platformance, iCubes,
   DigiZag, Admitad…): it tells you which network pays them and which offers exist.

Real conversion rates and commissions are not public. The report ranks hypotheses to
test with your own spend; it never states a conversion number.

## Run it

```bash
export APIFY_TOKEN=...            # required for keyword mode and Google Ads Transparency
export SERPER_API_KEY=...         # optional, cheaper plain Google lookups
export ANTHROPIC_API_KEY=...      # optional, only for the single-company written report

npx tsx src/cli.ts keywords "noon coupon code" "كود خصم نون" --country SA --language ar --top 5
npx tsx src/cli.ts keywords --file offers.local.txt --country SA --language ar --top 5
```

`offers.local.txt` lines look like `Noon :: كود خصم نون`. The part before `::` names the
merchant so it is not mistaken for an affiliate rival. Files named `offers.local*` or
`*.local.txt` are gitignored, keep private lists there.

Output (`rem-reports/keywords-<date>/`): `keywords.md` (human report), `keywords.json`,
and one `report.md` + `evidence.json` folder per torn-down rival.

From an agent: the `reverse_engineer_keywords` MCP tool does the same and returns the
markdown; ask it to turn the findings into ad copy and landing-page briefs for your offer.

## What it reads, and what it does not

| Signal | Source | Status |
|---|---|---|
| Live Google results incl. paid ads, per country/language | Apify `apify/google-search-scraper` | built; field names checked against the Actor's README, not yet against a live run |
| Ads that point at a rival's domain, with headline, description, days shown | Apify `scrapesage/google-ads-transparency-scraper` | built; same caveat |
| Ad copy patterns (coupon, % off, verified, year, free shipping, urgency; Arabic + English) | local regexes | built, unit tested |
| Network / tracker behind the rival's pages | local HTML scan | built; network patterns are name-based and unverified |
| Live Meta (Facebook / Instagram) ads on a keyword: video and image links, hook text, CTA, landing page, days running, Meta's "made with AI" label | Apify `apify/facebook-ads-scraper` (Ad Library), `--meta <n>` | built and run live for Saudi Arabia; about 0.006 USD per ad |
| Creative style per ad (real person, talking-head avatar, studio shot, screenshot...) and visible AI signs | Claude vision on one preview image per ad, `--creatives <n>` | built, unit tested; needs `ANTHROPIC_API_KEY` (not run live yet); it is a guess from one frame |
| TikTok Top Ads for a keyword and country: caption, video and cover links, landing page, likes, objective | Apify `automly/tiktok-creative-center-scraper`, `--tiktok <n>` | built and run live for Saudi Arabia; about 0.0023 USD per ad |
| Creative labels from your own Claude plan (no API key) | MCP tool `view_ad_creatives` | built and run live |
| LinkedIn ads, social, Reddit, founders | ScrapeCreators endpoints in REM | **not mapped to Apify yet**: reported as "not checked" with a manual link |

Google shows ads inconsistently to scrapers. An empty ad slot is not proof nobody bids.
Run the same keyword at different times before drawing conclusions.

## Meta ads, creatives and the "which tool made it" question

```bash
node dist/cli.js keywords --file offers.local.txt --country SA --language ar --top 0 --merchant-ads 0 --meta 8 --meta-keywords 6 --creatives 12
```

`--meta 8` reads 8 live Meta ads for the first keyword of each offer (the first `--meta-keywords` offers, fewer if the Apify budget would not cover them; the run stops early under 0.50 USD left). The report gets an advertiser table (ads, live, longest-running days, formats, landing domain, video share), the copy patterns of the Meta ad text, and per ad: hook, CTA, landing page and a link to the Ad Library entry. Direct video and image links are in `keywords.json`.

What can and cannot be known about how an ad was made:

- **Fact**: Meta's own "made with AI" label (`containsDigitalCreatedMedia`) is shown per ad. Only ads whose advertiser disclosed or Meta detected AI carry it, so an empty label proves nothing.
- **Guess, labelled as one**: with `ANTHROPIC_API_KEY` set, Claude looks at one preview frame per ad (Anthropic fetches the image URL, nothing is downloaded here) and labels the style (real person, talking-head avatar, studio product, lifestyle, screenshot, carousel card) plus visible AI signs, each with a confidence. It cannot name the tool (HeyGen, Higgsfield...) and does not try; a frame has no motion or sound. Model: `REM_VISION_MODEL` (default `claude-haiku-5-5`). Tokens are recorded in the credits ledger.
- Meta search is fuzzy: an Arabic coupon keyword also returns loosely related ads. Read the advertiser table, not just the count.

## Paid ads on the Google results page (SerpApi)

With `SERPAPI_API_KEY` set, results pages come from SerpApi's `google_ads` engine, placed in a city (Riyadh, Dubai, Cairo; `REM_SERP_LOCATION` to change, `REM_SERP_DEVICE=mobile` for phone results). One search per keyword and market.

Status, tested 2026-12-07: a US control search returned 6 ads, but **no Saudi or UAE keyword tried returned any ad**. SerpApi has an [open bug about missing Saudi ads](https://github.com/serpapi/public-roadmap/issues/4479). An empty result is therefore not evidence that nobody bids. Check a keyword in your own browser from the Gulf, or use Google Ads' Auction Insights for your own keywords.

## TikTok ads

`--tiktok 8` reads TikTok's "Top Ads" (Creative Center) for one keyword per offer. In an Arabic market the offer's first Arabic keyword is used: in a live Saudi test the English "noon" returned nothing and Arabic returned coupon-page competitors. It is a selection of well-performing ads, not everything an advertiser runs, with no start date; the keyword match is loose; the CTR figure is shown as returned (scale undocumented). Period: `REM_TIKTOK_PERIOD` (7, 30 or 180 days, default 180).

## Creative labels on your Claude plan

Register the server once, then ask Claude Code in plain words ("run the keyword report for Namshi in SA with 10 Meta and 10 TikTok ads, then look at the creatives and brief me"):

```powershell
claude mcp add --scope user rem -- node --env-file="<fork>\.env" "<fork>\dist\cli.js" mcp
```

`view_ad_creatives` fetches the preview images (only from Meta's and TikTok's image hosts) and hands them to your Claude with the captions; the labelling runs on your plan and counts against its limits. It reads the latest keyword report, or the `report_path` you give. Preview links expire after some days. It costs nothing at Apify.

Do not copy a rival's claim just because the ad performs: some Gulf coupon ads promise prices ("pay 1 SAR") that their own screenshot does not support, which risks ad rejection and breaching the merchant's affiliate terms.

## Recipe from your own ad sets

Competitors' targeting and bids are not public. Your own ad sets are the only source of a "what works" recipe for targeting and optimization settings. `scripts/own-data-recipe.py` reads (read-only) your dashboard database and ranks every setting by pooled ROAS (attributed revenue / spend, in USD), per platform: optimization goal, placements, devices, ages, genders, locations, languages, media type, category, network, offer, daily budget and bid, plus the best individual ad sets.

```bash
<project>/.venv/Scripts/python.exe scripts/own-data-recipe.py --env "<project>/.env" --days 90 --out rem-reports/recipe
```

It applies the dashboard's own rules so the totals match it: Google accounts that report month-to-date totals are turned into daily values first (otherwise spend is overstated about 7x), spend tax and commission cancellation are on by default (`--raw` turns them off). A setting that goes with a high ROAS is a lead to test, not proof: ad sets differ in offer and market, and the output shows ad-set counts and the share that were profitable so you can see how thin a row is. The output holds business data and lands in the gitignored `rem-reports/`.

## Costs

`rem credits` shows what REM has spent (Apify runs and Meta ads, Serper credits, SerpApi searches, Claude vision tokens, from a local ledger in the REM config folder) and the balances each vendor reports. Every `rem keywords` run prints the same summary and writes it into `keywords.md`. Cached answers are free and not counted. A keyword run stops early if the Apify monthly limit has under 0.50 USD left.

One Apify run per keyword, one per rival for Ads Transparency, plus Serper calls if set.
`--top 0` stops after the results pages. Budgets: `REM_MAX_CREDITS` (per teardown).
