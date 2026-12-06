#!/usr/bin/env python3
"""Recipe from your own ad sets: which targeting and optimization settings go with a high ROAS.

Reads (read-only) the ad-set settings, spend and attributed revenue from the scrapping
prototype database and ranks every setting value by pooled ROAS. Competitors' targeting is
not public, so this is the only place a real "what works" recipe can come from.

    <prototype>/.venv/Scripts/python.exe scripts/own-data-recipe.py \
        --env "<prototype>/.env" --days 90 --out rem-reports/recipe

Needs asyncpg (the prototype's virtualenv has it). The connection comes from the SHARED_KERNEL__POSTGRES_*
keys in the given .env; nothing is written to the database (read-only transaction) and
the output folder holds business data, so keep it out of git (rem-reports/ is ignored).

Money: spend is converted to USD with the latest fx_rates row per currency. The dashboard's
default adjustments are applied so figures match it: spend tax (EGP 14%, AED 5%) and
commission cancellation (networks 15%, Trendyol 10%). Use --raw to skip them.
"""
from __future__ import annotations

import argparse
import asyncio
import datetime
import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path

SPEND_TAX = {"EGP": 0.14, "AED": 0.05, "USD": 0.0}
CANCEL = {"network": 0.15, "trendyol": 0.10}

# Settings to rank. (column, label). List columns are exploded: an ad set counts once per value.
CATEGORICAL = [
    ("platform_name", "Platform"),
    ("objective", "Campaign objective"),
    ("optimization_goal", "Optimization goal"),
    ("billing_event", "Billing event"),
    ("conversion_location", "Conversion location"),
    ("publisher_platforms", "Publisher platforms"),
    ("placements", "Placements"),
    ("target_devices", "Devices"),
    ("age_ranges", "Age ranges"),
    ("target_genders", "Genders"),
    ("target_locations", "Locations"),
    ("target_languages", "Target languages"),
    ("audience_types", "Audience types"),
    ("ad_text_language", "Ad text language"),
    ("media_type", "Media type"),
    ("category", "Category"),
    ("network_name", "Network"),
    ("offer_name", "Offer"),
]
NUMERIC = [("daily_budget", "Daily budget"), ("bid_amount", "Bid amount")]


def load_env(path: str) -> dict[str, str]:
    env: dict[str, str] = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip("\"'")
    return env


SPEND_SQL = """
select ad_set_id, max(account_id) account_id, max(account_name) account_name, max(platform_name) platform_name,
       max(currency) currency, date, sum(spend_native) spend
from mv_adset_daily_metrics where date >= current_date - $1::int group by ad_set_id, date order by ad_set_id, date
"""

REV_SQL = """
with cm as (
  select adset_id, sum(revenue) rev from mv_commission_daily_metrics
  where date >= current_date - $1::int and adset_id is not null group by adset_id
), tr as (
  select adset_id, sum(earnings) rev from mv_trendyol_daily_metrics
  where date >= current_date - $1::int and adset_id is not null group by adset_id
)
select a.id ad_set_id, coalesce(cm.rev, 0) net_rev, coalesce(tr.rev, 0) ty_rev,
       c.objective,
       a.name, a.optimization_goal, a.billing_event, a.conversion_location, a.publisher_platforms, a.placements,
       a.target_devices, a.age_ranges, a.target_genders, a.target_locations, a.target_languages, a.audience_types,
       a.ad_text_language, a.media_type, a.category, a.network_name, a.offer_name, a.daily_budget, a.bid_amount
from ad_sets a
left join campaigns c on c.id = a.campaign_id
left join cm on cm.adset_id = a.id
left join tr on tr.adset_id = a.id
where a.id in (select distinct ad_set_id from mv_adset_daily_metrics where date >= current_date - $1::int)
"""

FX_SQL = "select from_currency, date, rate from fx_rates where to_currency = 'USD' and date >= current_date - $1::int - 10"


def cumulative_config(env: dict[str, str]):
    """Google accounts whose rows are month-to-date totals (same env keys the gateway reads)."""
    full: set[str] = set(json.loads(env.get("GATEWAY__CUMULATIVE_GOOGLE_ACCOUNTS") or "[]"))
    until = {k: v for k, v in json.loads(env.get("GATEWAY__CUMULATIVE_GOOGLE_UNTIL") or "{}").items()}
    return full, until


async def fetch(env: dict[str, str], days: int):
    import asyncpg  # imported late so --help works without it

    conn = await asyncpg.connect(
        user=env["SHARED_KERNEL__POSTGRES_USER"],
        password=env["SHARED_KERNEL__POSTGRES_PASSWORD"],
        host=env["SHARED_KERNEL__POSTGRES_HOST"],
        port=int(env["SHARED_KERNEL__POSTGRES_PORT"]),
        database=env["SHARED_KERNEL__POSTGRES_DB"],
        timeout=20,
    )
    try:
        await conn.execute("SET default_transaction_read_only = on")
        await conn.execute("SET statement_timeout = '90s'")
        fx: dict[str, list] = defaultdict(list)
        for r in await conn.fetch(FX_SQL, days):
            fx[r["from_currency"]].append((r["date"], float(r["rate"])))
        for k in fx:
            fx[k].sort()
        spend = [dict(r) for r in await conn.fetch(SPEND_SQL, days)]
        rev = {r["ad_set_id"]: dict(r) for r in await conn.fetch(REV_SQL, days)}
        return fx, spend, rev
    finally:
        await conn.close()


def rate_on(fx, cur: str, day) -> float | None:
    if cur == "USD":
        return 1.0
    series = fx.get(cur)
    if not series:
        return None
    best = series[0][1]
    for d, r in series:
        if d > day:
            break
        best = r
    return best


def to_usd(spend_rows, rev, fx, cumulative, raw: bool):
    """One record per ad set. Cumulative Google accounts are turned into daily values the way
    the dashboard does (value minus the previous row of the same month), then taxed and converted per day."""
    full, until = cumulative
    by_set: dict[str, list] = defaultdict(list)
    for r in spend_rows:
        by_set[r["ad_set_id"]].append(r)
    out = []
    for sid, rows in by_set.items():
        info = rev.get(sid)
        if not info:
            continue
        total = 0.0
        prev = None
        for r in rows:
            cur = r["currency"] or "USD"
            rate = rate_on(fx, cur, r["date"])
            if rate is None:
                continue
            v = float(r["spend"] or 0)
            acc = (r["account_id"], r["account_name"])
            is_cum = any(a in full for a in acc) or any(
                a in until and r["date"] <= datetime.date.fromisoformat(str(until[a])) for a in acc
            )
            if is_cum and prev is not None and prev["date"].month == r["date"].month:
                v = v - float(prev["spend"] or 0)
            prev = r
            total += v * rate * (1 if raw else 1 + SPEND_TAX.get(cur, 0.0))
        net = float(info["net_rev"]) * (1 if raw else 1 - CANCEL["network"])
        ty = float(info["ty_rev"]) * (1 if raw else 1 - CANCEL["trendyol"])
        out.append({**info, "platform_name": rows[-1]["platform_name"], "spend_usd": total, "rev_usd": net + ty})
    return out


def values_of(r, col):
    v = r.get(col)
    if v is None:
        return ["(not set)"]
    if isinstance(v, (list, tuple)):
        return [str(x) for x in v] or ["(not set)"]
    return [str(v)]


def rank(rows, col, min_n, min_spend):
    base_spend = sum(r["spend_usd"] for r in rows)
    base_rev = sum(r["rev_usd"] for r in rows)
    base = base_rev / base_spend if base_spend else 0.0
    groups = defaultdict(list)
    for r in rows:
        for v in set(values_of(r, col)):
            groups[v].append(r)
    out = []
    for v, rs in groups.items():
        sp = sum(x["spend_usd"] for x in rs)
        rv = sum(x["rev_usd"] for x in rs)
        if len(rs) < min_n or sp < min_spend:
            continue
        roas = rv / sp if sp else 0.0
        out.append({
            "value": v, "ad_sets": len(rs), "spend_usd": round(sp), "revenue_usd": round(rv), "roas": round(roas, 2),
            "lift_vs_all": round(roas / base, 2) if base else None,
            "profitable_share": round(sum(1 for x in rs if x["rev_usd"] > x["spend_usd"]) / len(rs), 2),
        })
    return sorted(out, key=lambda x: x["roas"], reverse=True), base


def bucket_numeric(rows, col, min_n, min_spend):
    vals = [float(r[col]) for r in rows if r.get(col)]
    if len(vals) < 20:
        return [], 0.0
    qs = statistics.quantiles(vals, n=4)
    def label(x):
        if x is None or not x:
            return "(not set)"
        x = float(x)
        return f"<= {qs[0]:.2f}" if x <= qs[0] else f"{qs[0]:.2f}-{qs[1]:.2f}" if x <= qs[1] else f"{qs[1]:.2f}-{qs[2]:.2f}" if x <= qs[2] else f"> {qs[2]:.2f}"
    tmp = [{**r, f"_{col}": label(r.get(col))} for r in rows]
    return rank(tmp, f"_{col}", min_n, min_spend)


def render(report) -> str:
    L = [f"# Recipe from your own ad sets ({report['days']} days)", "",
         f"{report['ad_sets']} ad sets with spend, USD {report['spend_usd']:,} spent, USD {report['revenue_usd']:,} attributed revenue, pooled ROAS {report['roas']}.",
         "", "ROAS = attributed revenue / spend (both in USD). A setting that goes with a high ROAS is a lead to test, not proof of cause: ad sets differ in offer and market.",
         f"Adjustments applied: {report['adjustments']}.", ""]
    for scope, sections in report["scopes"].items():
        L += [f"## {scope}", ""]
        for title, rows in sections.items():
            if not rows:
                continue
            L += [f"### {title}", "", "| Value | Ad sets | Spend USD | Revenue USD | ROAS | vs all | Profitable |", "|---|---|---|---|---|---|---|"]
            for x in rows[:12]:
                L.append(f"| {x['value']} | {x['ad_sets']} | {x['spend_usd']:,} | {x['revenue_usd']:,} | {x['roas']} | {x['lift_vs_all']}x | {int(x['profitable_share'] * 100)}% |")
            L.append("")
    L += ["## Best ad sets (the winning combinations)", "", "| ROAS | Spend USD | Platform | Offer | Goal | Placements | Locations | Language | Media |", "|---|---|---|---|---|---|---|---|---|"]
    for x in report["top_ad_sets"]:
        L.append(f"| {x['roas']} | {x['spend_usd']:,} | {x['platform']} | {x['offer']} | {x['goal']} | {x['placements']} | {x['locations']} | {x['language']} | {x['media']} |")
    L.append("")
    return "\n".join(L)


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--env", required=True, help="path to the .env that holds SHARED_KERNEL__POSTGRES_*")
    ap.add_argument("--days", type=int, default=90)
    ap.add_argument("--min-spend-usd", type=float, default=50, help="ignore ad sets that spent less")
    ap.add_argument("--min-group-ad-sets", type=int, default=5)
    ap.add_argument("--min-group-spend-usd", type=float, default=200)
    ap.add_argument("--raw", action="store_true", help="skip the dashboard's default tax / cancellation adjustments")
    ap.add_argument("--out", default="rem-reports/recipe")
    a = ap.parse_args()

    env = load_env(a.env)
    fx, spend_rows, rev = await fetch(env, a.days)
    rows = [r for r in to_usd(spend_rows, rev, fx, cumulative_config(env), a.raw) if r["spend_usd"] >= a.min_spend_usd]
    if not rows:
        print("no ad sets with enough spend", file=sys.stderr)
        return 1
    total_sp = sum(r["spend_usd"] for r in rows)
    total_rv = sum(r["rev_usd"] for r in rows)

    scopes: dict[str, dict[str, list]] = {}
    platforms = sorted({r["platform_name"] for r in rows})
    for scope, subset in [("All platforms", rows)] + [(p, [r for r in rows if r["platform_name"] == p]) for p in platforms]:
        sections = {}
        for col, label in CATEGORICAL:
            if scope != "All platforms" and col == "platform_name":
                continue
            ranked, _ = rank(subset, col, a.min_group_ad_sets, a.min_group_spend_usd)
            sections[label] = ranked
        for col, label in NUMERIC:
            ranked, _ = bucket_numeric(subset, col, a.min_group_ad_sets, a.min_group_spend_usd)
            sections[label] = ranked
        scopes[scope] = sections

    best = sorted([r for r in rows if r["spend_usd"] >= max(a.min_spend_usd, 200)], key=lambda r: r["rev_usd"] / r["spend_usd"], reverse=True)[:15]
    j = lambda v: ", ".join(v) if isinstance(v, (list, tuple)) and v else (v or "-")
    report = {
        "days": a.days, "ad_sets": len(rows), "spend_usd": round(total_sp), "revenue_usd": round(total_rv),
        "roas": round(total_rv / total_sp, 2) if total_sp else 0,
        "adjustments": "none (raw)" if a.raw else "spend tax EGP 14% / AED 5%, commission cancellation networks 15% / Trendyol 10%",
        "scopes": scopes,
        "top_ad_sets": [{"roas": round(r["rev_usd"] / r["spend_usd"], 2), "spend_usd": round(r["spend_usd"]), "platform": r["platform_name"], "offer": r["offer_name"] or "-", "goal": r["optimization_goal"] or "-",
                         "placements": j(r["placements"]), "locations": j(r["target_locations"]), "language": r["ad_text_language"] or "-", "media": r["media_type"] or "-"} for r in best],
    }
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "recipe.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "recipe.md").write_text(render(report), encoding="utf-8")
    print(out / "recipe.md")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
