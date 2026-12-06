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
| Meta, TikTok, LinkedIn ads, social, Reddit, founders | ScrapeCreators endpoints in REM | **not mapped to Apify yet**: reported as "not checked" with a manual link |

Google shows ads inconsistently to scrapers. An empty ad slot is not proof nobody bids.
Run the same keyword at different times before drawing conclusions.

## Costs

`rem credits` shows what REM has spent (Apify runs, Serper credits, SerpApi searches, from a local ledger in the REM config folder) and the balances each vendor reports. Every `rem keywords` run prints the same summary and writes it into `keywords.md`. Cached answers are free and not counted. A keyword run stops early if the Apify monthly limit has under 0.50 USD left.

One Apify run per keyword, one per rival for Ads Transparency, plus Serper calls if set.
`--top 0` stops after the results pages. Budgets: `REM_MAX_CREDITS` (per teardown).
