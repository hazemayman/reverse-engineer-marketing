import { scrapeCreatorsFromEnv } from "../sources/scrapecreators.js";
import { ApifyClient, apifyTokenFromEnv } from "./apify.js";
import { ApifyProvider } from "./apify-provider.js";
import { SerperClient, serperKeyFromEnv } from "./serper.js";
import type { DataProvider, Locale } from "./types.js";

export type { DataProvider, Locale } from "./types.js";
export { UnsupportedPathError } from "./types.js";

export function localeFromEnv(): Locale {
  return { country: process.env.REM_COUNTRY || undefined, language: process.env.REM_LANGUAGE || undefined };
}

/**
 * Pick the data provider from the environment.
 *   REM_PROVIDER=scrapecreators | apify   (default: Scrape Creators when its key is set, else Apify)
 * Apify needs APIFY_TOKEN; SERPER_API_KEY is optional and makes plain Google lookups cheaper.
 */
export function providerFromEnv(budget: number, locale: Locale = localeFromEnv()): DataProvider | null {
  const want = process.env.REM_PROVIDER?.toLowerCase();
  if (want !== "apify") {
    const sc = scrapeCreatorsFromEnv(budget);
    if (sc) return sc;
    if (want === "scrapecreators") return null;
  }
  const token = apifyTokenFromEnv();
  if (!token) return null;
  const serperKey = serperKeyFromEnv();
  return new ApifyProvider(new ApifyClient(token, budget), serperKey ? new SerperClient(serperKey, budget * 2) : null, locale);
}
