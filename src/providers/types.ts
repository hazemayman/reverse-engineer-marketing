/**
 * What REM's collectors need from a paid data source. The collectors were written
 * against Scrape Creators' endpoints (`/v1/google/search`, `/v1/google/company/ads`…),
 * so every provider speaks that contract: it takes a Scrape Creators style path +
 * params and returns the response shape the collectors already read. A provider that
 * cannot serve a path throws {@link UnsupportedPathError}; the collector records the
 * channel as "unknown" with a manual-check link, same as when no key is set.
 */
export interface DataProvider {
  readonly name: string;
  /** Billable calls made so far (Scrape Creators credits, Apify runs, Serper queries). */
  readonly spent: number;
  readonly budget: number;
  can(n?: number): boolean;
  get<T = any>(path: string, params: Record<string, string | number | undefined>): Promise<T | null>;
}

export class UnsupportedPathError extends Error {
  constructor(provider: string, path: string) {
    super(`${provider} provider does not support ${path} yet`);
    this.name = "UnsupportedPathError";
  }
}

/** Where the ads and results are looked up (ISO 3166 alpha-2) and the result language. */
export interface Locale {
  country?: string;
  language?: string;
}
