#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { synthesize } from "./analyze/synthesize.js";
import { applyConfig } from "./config.js";
import { AREAS, reverseEngineer, VERSION, type Area } from "./index.js";
import { renderMarkdown } from "./report/markdown.js";
import { validateReport } from "./report/validate.js";

try {
  process.loadEnvFile(".env");
} catch {
  // no .env in cwd
}
applyConfig();

const HELP = `reverse-engineer-marketing v${VERSION}

Reverse engineer any company's marketing from one link.

Usage
  rem <url>                 website, App Store or Google Play link
  rem web                   open the local web app (uses your Claude Code / Codex plan)
  rem mcp                   run the MCP server (stdio) for Claude Code, Codex, Cursor…
  rem doctor                show which sources your keys unlock
  rem setup                 connect REM to Claude Code / Codex (shows the plan, asks first)
  rem keywords <kw>...      who wins Google for your keywords (paid + organic), then tear down the rivals
  rem credits               what you have spent (Apify runs, Serper/SerpApi credits) and the balances left
  rem diff <domain>         what changed since the previous run (or: rem diff <runA> <runB>)
  rem demo                  open a recorded Cal AI teardown in the web app — no keys needed

Options
  --no-ai                   skip the written strategy; evidence report only
  --json                    print the evidence bundle as JSON to stdout
  --out <dir>               output folder (default ./rem-reports/<domain>-<date>)
  --only <areas>            comma list: ${AREAS.join(",")}
  --handle <platform=name>  override a discovered handle, e.g. --handle tiktok=notionhq
  --model <id>              Claude model for the report (default claude-opus-5)
  --max-credits <n>         Scrape Creators budget per run (default 50)
  --port <n>                web app port (default 4321)
  --country <cc[,cc]>       keywords/ads: market(s), e.g. SA or SA,AE or SA:ar,AE:en (language per market)
  --language <ll>           keywords: result language, e.g. ar, en (also REM_LANGUAGE)
  --top <n>                 keywords: rivals to tear down (default 5, 0 = results pages only)
  --file <path>             keywords: one keyword per line ("offer :: keyword" to name the merchant)
  --merchant-ads <n>        keywords: merchant domains looked up in Google Ads Transparency (default 12, 0 = skip)
  --meta <n>                keywords: also read <n> live Meta (Facebook/Instagram) ads per offer's first keyword
                            (about 0.006 USD per ad; videos, images, hooks, landing pages, running days)
  --tiktok <n>              keywords: also read <n> TikTok Top Ads per offer keyword (about 0.0023 USD per ad)
  --meta-keywords <n>       keywords: how many offers get the Meta search (default 12)
  --creatives <n>           keywords: ads whose preview image Claude labels (style, AI signs; needs ANTHROPIC_API_KEY, default 12, 0 = off)
  --client <list>           setup: claude_code,codex (default: all detected)
  --dry-run / --yes         setup: only show the plan / apply without asking
  --no-open                 don't open the browser for rem web
  -q, --quiet               no progress output

Keys (all optional): SCRAPECREATORS_API_KEY or APIFY_TOKEN (+ SERPER_API_KEY), ANTHROPIC_API_KEY — see .env.example`;

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const cmd = args._[0];
  if (!cmd || args.help) {
    console.log(HELP);
    return cmd ? 0 : 1;
  }
  if (args.version) {
    console.log(VERSION);
    return 0;
  }
  if (cmd === "mcp") {
    const { startMcp } = await import("./mcp.js");
    await startMcp();
    return -1; // keep running
  }
  if (cmd === "web") {
    const { startWeb } = await import("./web/server.js");
    const url = await startWeb(Number(args.port ?? process.env.REM_PORT ?? 4321));
    console.log(`REM is running at ${url}  (Ctrl+C to stop)`);
    if (!args["no-open"]) openBrowser(url);
    return -1;
  }
  if (cmd === "doctor") return doctor();
  if (cmd === "setup") {
    const { setup } = await import("./setup.js");
    return setup({ clients: args.client ? String(args.client).split(",") : [], yes: Boolean(args.yes), dryRun: Boolean(args["dry-run"]), json: Boolean(args.json) });
  }
  if (cmd === "keywords") return keywords(args);
  if (cmd === "credits") return credits(args);
  if (cmd === "diff") return diff(args._.slice(1), Boolean(args.json));
  if (cmd === "demo") return demo(Boolean(args["no-open"]), Number(args.port ?? process.env.REM_PORT ?? 4321));

  const log = args.quiet || args.json ? () => {} : (m: string) => console.error(m);
  const only = args.only ? (String(args.only).split(",").map(s => s.trim()) as Area[]) : undefined;
  const bad = only?.filter(a => !AREAS.includes(a));
  if (bad?.length) throw new Error(`Unknown area(s): ${bad.join(", ")}. Use: ${AREAS.join(", ")}`);
  const handles = Object.fromEntries(([] as string[]).concat(args.handle ?? []).map(h => h.split("=") as [string, string]).filter(([k, v]) => k && v));

  const t0 = Date.now();
  const bundle = await reverseEngineer(cmd, { only, handles, maxCredits: args["max-credits"] ? Number(args["max-credits"]) : undefined, log });
  log(`✓ ${bundle.evidence.length} evidence items, ${bundle.unknowns.length} unknowns in ${((Date.now() - t0) / 1000).toFixed(1)}s${bundle.credits.scrapecreators != null ? ` (${bundle.credits.scrapecreators} credits)` : ""}`);

  if (args.json) {
    process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
    return 0;
  }

  let narrative: string | undefined;
  if (!args["no-ai"]) {
    if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
      log("→ writing strategy report with Claude…");
      try {
        const res = await synthesize(bundle, { model: args.model });
        narrative = res.markdown;
        const v = validateReport(narrative, bundle);
        log(`✓ report by ${res.model} (${res.usage.output} output tokens) · validation ${Math.round(v.score * 100)}%${v.ok ? "" : ` — ${v.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`).join("; ")}`}`);
      } catch (err) {
        log(`! synthesis failed: ${err instanceof Error ? err.message : err} — writing evidence report instead`);
      }
    } else log("· ANTHROPIC_API_KEY not set — writing the evidence report (use MCP to let your agent write the strategy)");
  }

  const dir = resolve(args.out ?? join("rem-reports", `${(bundle.target.domain ?? bundle.brand).replace(/[^a-z0-9.-]/gi, "_")}-${bundle.generatedAt.slice(0, 10)}`));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "evidence.json"), JSON.stringify(bundle, null, 2));
  await writeFile(join(dir, "report.md"), renderMarkdown(bundle, { narrative }));
  console.log(join(dir, "report.md"));
  log("\nNeed UGC creatives to run what you just found? → https://dansugc.com/?utm_source=rem&utm_medium=cli&utm_campaign=reverse-engineer-marketing");
  return 0;
}

async function keywords(args: Args): Promise<number> {
  const { analyzeKeywords, parseKeywordLines, parseMarkets, renderKeywordReport } = await import("./keywords.js");
  const { readFile } = await import("node:fs/promises");
  const inputs = [...args._.slice(1).map(k => ({ keyword: k })), ...(args.file ? parseKeywordLines(await readFile(String(args.file), "utf8")) : [])];
  const log = args.quiet || args.json ? () => {} : (m: string) => console.error(m);
  const markets = parseMarkets(args.country ? String(args.country) : undefined, args.language ? String(args.language) : undefined);
  const base = args.out ? resolve(args.out) : undefined;
  const results: { market: string; report: Awaited<ReturnType<typeof analyzeKeywords>>["report"] }[] = [];
  for (const locale of markets) {
    const market = locale.country ?? "ANY";
    log(`
=== market ${market}${locale.language ? ` (${locale.language})` : ""} ===`);
    const { report, bundles } = await analyzeKeywords(inputs, {
      locale,
      top: args.top !== undefined ? Number(args.top) : undefined,
      merchantAds: args["merchant-ads"] !== undefined ? Number(args["merchant-ads"]) : undefined,
      meta: args.meta !== undefined ? Number(args.meta) : undefined,
      tiktok: args.tiktok !== undefined ? Number(args.tiktok) : undefined,
      metaKeywords: args["meta-keywords"] !== undefined ? Number(args["meta-keywords"]) : undefined,
      creatives: args.creatives !== undefined ? Number(args.creatives) : undefined,
      maxCredits: args["max-credits"] ? Number(args["max-credits"]) : undefined,
      log,
    });
    results.push({ market, report });
    await (await import("./creatives.js")).saveLatestReport(report);
    if (args.json) continue;
    const root = base ?? resolve(join("rem-reports", `keywords-${report.generatedAt.slice(0, 10)}`));
    const dir = markets.length > 1 ? join(root, market) : root;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "keywords.json"), JSON.stringify(report, null, 2));
    await writeFile(join(dir, "keywords.md"), renderKeywordReport(report));
    for (const [domain, bundle] of bundles) {
      const sub = join(dir, domain.replace(/[^a-z0-9.-]/gi, "_"));
      await mkdir(sub, { recursive: true });
      await writeFile(join(sub, "evidence.json"), JSON.stringify(bundle, null, 2));
      await writeFile(join(sub, "report.md"), renderMarkdown(bundle, {}));
    }
    console.log(join(dir, "keywords.md"));
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(results.length === 1 ? results[0]!.report : Object.fromEntries(results.map(r => [r.market, r.report])), null, 2)}
`);
    return 0;
  }
  const last = results[results.length - 1]?.report.spend;
  if (last) {
    const { formatBalances } = await import("./ledger.js");
    for (const l of formatBalances(last.after)) log(`  ${l}`);
  }
  return 0;
}

async function credits(args: Args): Promise<number> {
  const { readLedger, totals, formatTotals, readBalances, formatBalances } = await import("./ledger.js");
  const entries = readLedger();
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const balances = await readBalances();
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ today: totals(entries, today), thisMonth: totals(entries, month), allTime: totals(entries), balances }, null, 2)}\n`);
    return 0;
  }
  console.log(`Spent by REM (cached answers are free and not counted)\n  today:      ${formatTotals(totals(entries, today))}\n  this month: ${formatTotals(totals(entries, month))}\n  all time:   ${formatTotals(totals(entries))}\n\nAccount balances (from each vendor)`);
  const b = formatBalances(balances);
  console.log(b.length ? b.map(x => `  ${x}`).join("\n") : "  none available (no keys set)");
  return 0;
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const argv = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, argv, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

function doctor(): number {
  const sc = Boolean(process.env.SCRAPECREATORS_API_KEY || process.env.SCRAPE_CREATORS_API_KEY);
  const ap = Boolean(process.env.APIFY_TOKEN || process.env.APIFY_API_TOKEN);
  const sp = Boolean(process.env.SERPER_API_KEY);
  const sa = Boolean(process.env.SERPAPI_API_KEY || process.env.SERPAPI_KEY);
  const ai = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  const row = (ok: boolean, name: string, what: string) => console.log(`${ok ? "✓" : "·"} ${name.padEnd(24)} ${what}`);
  console.log(`reverse-engineer-marketing v${VERSION} · node ${process.version}\n`);
  row(true, "free sources", "website, pixels + GTM, SEO/sitemaps, AI-crawler stance, Wayback history, App Store/Play, Hacker News");
  row(sc, "SCRAPECREATORS_API_KEY", sc ? "Meta/Google/LinkedIn ad libraries, TikTok/IG/YouTube/X/LinkedIn stats, founders, Reddit, Product Hunt" : "not set — paid/social/founders become manual-check links (https://scrapecreators.com)");
  row(ap, "APIFY_TOKEN", ap ? "Google Ads Transparency (ads by domain), live Google results with paid ads (rem keywords)" : "not set: used instead of Scrape Creators; unlocks keyword mode");
  row(sp, "SERPER_API_KEY", sp ? "cheap Google lookups for the Apify provider" : "not set: optional");
  row(sa, "SERPAPI_API_KEY", sa ? "live Google results WITH paid ads per country (rem keywords)" : "not set: keyword mode cannot see who bids on a keyword");
  row(ai, "ANTHROPIC_API_KEY", ai ? `written strategy report (${process.env.REM_MODEL ?? "claude-opus-5"})` : "not set — CLI writes the evidence report; via MCP your agent writes the strategy");
  return 0;
}

async function diff(refs: string[], asJson: boolean): Promise<number> {
  const { diffRuns, renderDiff } = await import("./report/diff.js");
  const { resolveRun, runsForDomain, loadRun } = await import("./runs.js");
  let a, b;
  if (refs.length === 1) {
    const runs = await runsForDomain(refs[0]!);
    if (runs.length < 2) throw new Error(`Need two saved runs of ${refs[0]} to diff (found ${runs.length}). Run \`rem ${refs[0]}\` again later.`);
    [b, a] = [await loadRun(runs[0]!.id), await loadRun(runs[1]!.id)];
  } else if (refs.length === 2) {
    [a, b] = [await resolveRun(refs[0]!), await resolveRun(refs[1]!)];
  } else throw new Error("usage: rem diff <domain>  |  rem diff <runA> <runB>");
  const d = diffRuns(a, b);
  console.log(asJson ? JSON.stringify(d, null, 2) : renderDiff(d));
  return 0;
}

/** Keyless demo: load the bundled Cal AI run (evidence + written report) and open it in the web app. */
async function demo(noOpen: boolean, port: number): Promise<number> {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname } = await import("node:path");
  const { saveReport, RUNS_DIR } = await import("./runs.js");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "examples");
  const bundle = JSON.parse(await readFile(join(root, "calai.app.evidence.json"), "utf8"));
  const report = (await readFile(join(root, "calai.app.md"), "utf8")).split(/\n---\n\n## Evidence/)[0]!;
  const id = "demo-calai.app";
  await mkdir(RUNS_DIR, { recursive: true });
  await writeFile(join(RUNS_DIR, `${id}.json`), JSON.stringify(bundle, null, 2));
  await saveReport(id, report, { engine: "claude-code", model: "recorded example" });
  console.log(`Demo run saved (no keys used): ${id}`);
  const { startWeb } = await import("./web/server.js");
  const url = await startWeb(port);
  console.log(`Open ${url}/#/run/${id}  (Ctrl+C to stop)`);
  if (!noOpen) openBrowser(`${url}/#/run/${id}`);
  return -1;
}

interface Args {
  _: string[];
  [k: string]: any;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  const flags = new Set(["no-ai", "json", "quiet", "help", "version", "no-open", "yes", "dry-run"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-q") out.quiet = true;
    else if (a === "-h") out.help = true;
    else if (a === "-v") out.version = true;
    else if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s) as [string, string | undefined];
      if (flags.has(k)) out[k] = true;
      else {
        const v = inline ?? argv[++i];
        if (v === undefined) throw new Error(`--${k} needs a value`);
        out[k] = k === "handle" ? [...(out.handle ?? []), v] : v;
      }
    } else out._.push(a);
  }
  return out;
}

main(process.argv.slice(2)).then(
  code => {
    if (code >= 0) process.exitCode = code;
  },
  err => {
    console.error(`error: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  },
);
