import { setTimeout as sleep } from "node:timers/promises";

import { primaryLanguage } from "@lobbystack/shared";

import { normalizedPageUrl, pageExclusionKey, pagesInLanguage, selectWebsiteCandidates, selectWebsitePages, type CandidatePage } from "./pageSelection";
import { createPublicTextFetcher, type PublicTextFetcher } from "./publicFetch";
import { discoverSitemapPages } from "./sitemap";
import { assertPublicHttpUrl } from "./urlSafety";

export type CrawlPage = { url: string; title?: string; markdown?: string; language?: string };
type JobPage = { metadata?: { sourceURL?: string; url?: string; title?: string; language?: string; statusCode?: number }; markdown?: string };
type JobResponse = { success?: boolean; id?: string; status?: string; completed?: number; total?: number; next?: string | null; data?: JobPage[] };

/** How far a running read is: pages fetched so far, out of the pages it expects to fetch. */
export type CrawlProgress = { fetched: number; total: number };
export type CrawlProgressListener = (progress: CrawlProgress) => void;

/**
 * A refused crawl request. `transient` marks a rate limit or a server error,
 * which a later try can get past; `retryAfterMs` carries the provider's
 * Retry-After when it sent one.
 */
export class CrawlRequestError extends Error {
  readonly transient: boolean;
  /** The crawling account has no credits left (402): nothing gets better by trying again soon. */
  readonly outOfCredits: boolean;
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super(`Website crawl failed with status ${status}.`);
    this.name = "CrawlRequestError";
    this.transient = status === 429 || status >= 500;
    this.outOfCredits = status === 402;
  }
}

/** The pages a website lists, ranked and in the business's language, as a weekly refresh checks them. */
export type ListedWebsitePages = { pages: CandidatePage[]; fromSitemap: boolean };

// A few quick tries ride out a short rate limit without restarting the crawl.
const REQUEST_ATTEMPTS = 3;
const MAX_REQUEST_WAIT_MS = 30_000;
/** The most pages one read takes, whatever the caller asks. */
const MAX_PAGES = 1000;
/**
 * Each page's main content as markdown, without its scripts, styles or
 * site navigation. A docs site's inline scripts otherwise end up in its
 * pages' text and fill the business's knowledge storage. What a page hides
 * from screen readers stays in: closed accordion panels, inactive tabs and
 * carousel slides, and a whole page behind an open modal are marked
 * aria-hidden, and Firecrawl removes an excluded element with its text.
 */
export const SCRAPE_OPTIONS = { formats: ["markdown"], onlyMainContent: true, excludeTags: ["script", "style", "noscript", "template", "nav", "footer"] };

/** Whether a read leaves out what a page hides from screen readers. The knowledge search benchmark builds its pages to match. */
export function firecrawlDropsHiddenContent(): boolean {
  return SCRAPE_OPTIONS.excludeTags.some((selector) => selector.includes("aria-hidden"));
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** Drops pages whose `<html lang>` names another language, unless that would drop them all. */
function keepLanguage(pages: CrawlPage[], locale: string | null | undefined): CrawlPage[] {
  const target = primaryLanguage(locale);
  if (!target) return pages;
  const kept = pages.filter((page) => !page.language || primaryLanguage(page.language) === target);
  return kept.length ? kept : pages;
}

/** The pages whose address isn't in `exclude`: pages someone deleted from the website. */
function without<T extends { url: string }>(pages: T[], exclude: readonly string[] | undefined): T[] {
  if (!exclude?.length) return pages;
  const excluded = new Set(exclude.map(pageExclusionKey).filter((key): key is string => key !== null));
  return pages.filter((page) => !excluded.has(pageExclusionKey(page.url) ?? ""));
}

/**
 * Passes on a job's page counts. A link crawl's total grows as it finds links,
 * so both counts stop at the most pages the job takes. A listener that throws
 * doesn't stop the read.
 */
function reportProgress(payload: JobResponse, limit: number, onProgress: CrawlProgressListener): void {
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
  const completed = count(payload.completed);
  const total = count(payload.total);
  if (completed === undefined && total === undefined) return;
  const expected = Math.min(limit, Math.max(total ?? 0, completed ?? 0) || limit);
  try {
    onProgress({ fetched: Math.min(completed ?? 0, expected), total: expected });
  } catch {
    // Progress is for show: the read goes on.
  }
}

/**
 * One page for each text. The link crawl can return a page twice under
 * addresses that differ only by a query string, such as the home page with a
 * tracking parameter; the shortest address is kept. Pages with no text stay.
 */
function withoutDuplicateText(pages: CrawlPage[]): CrawlPage[] {
  const kept = new Map<string, CrawlPage>();
  const untexted: CrawlPage[] = [];
  for (const page of pages) {
    const text = page.markdown?.trim();
    if (!text) { untexted.push(page); continue; }
    const earlier = kept.get(text);
    if (!earlier || page.url.length < earlier.url.length) kept.set(text, page);
  }
  const chosen = new Set([...kept.values(), ...untexted]);
  return pages.filter((page) => chosen.has(page));
}

/** The pages whose URL is in `order`, sorted as it lists them. */
function inOrder(pages: CrawlPage[], order: string[]): CrawlPage[] {
  const rank = new Map(order.map((url, index) => [url, index]));
  const position = (page: CrawlPage) => rank.get(normalizedPageUrl(page.url) ?? "");
  return pages.filter((page) => position(page) !== undefined).sort((left, right) => position(left)! - position(right)!);
}

/**
 * Reads a website through Firecrawl. It lists the site's pages from its
 * sitemaps, keeps those in the business's language, ranks them by kind and
 * scrapes the first `limit` in one batch. A site without a sitemap falls back
 * to Firecrawl's link crawl. Pages come back in rank order.
 */
export class FirecrawlProvider {
  private readonly fetchText: PublicTextFetcher;

  constructor(private readonly config: { apiKey: string; baseUrl?: string; pollIntervalMs?: number; retryDelayMs?: number; timeoutMs?: number; fetchText?: PublicTextFetcher }) {
    this.fetchText = config.fetchText ?? createPublicTextFetcher();
  }

  /**
   * Reads up to `limit` pages of the site at `url`, none of those in `exclude`. `locale` is the business's language; without it, the site's own.
   * `onProgress` hears the provider's page counts each time it checks on the read.
   */
  async crawl(input: { url: string; limit?: number; locale?: string | null; exclude?: readonly string[]; onProgress?: CrawlProgressListener }): Promise<CrawlPage[]> {
    const url = await assertPublicHttpUrl(input.url);
    const limit = Math.max(1, Math.min(MAX_PAGES, Math.floor(input.limit ?? 50)));
    const deadline = Date.now() + (this.config.timeoutMs ?? 5 * 60_000);
    if (deadline <= Date.now()) throw new Error("Website crawl timed out before completion.");
    const listed = await discoverSitemapPages(url, this.fetchText).catch(() => []);
    if (listed.length) {
      // The address the operator gave is read even when the sitemap leaves it out.
      const candidates = without(listed.some((page) => page.url === url.toString()) ? listed : [{ url: url.toString(), language: null }, ...listed], input.exclude);
      const chosen = selectWebsitePages(candidates, { locale: input.locale, limit });
      const scraped = await this.runJob("v2/batch/scrape", { urls: chosen, ...SCRAPE_OPTIONS, ignoreInvalidURLs: true }, deadline, chosen.length, url, input.onProgress);
      return keepLanguage(inOrder(scraped, chosen), input.locale);
    }
    const crawled = await this.runJob("v2/crawl", { url: url.toString(), limit, scrapeOptions: SCRAPE_OPTIONS }, deadline, limit, url, input.onProgress);
    // The link crawl can't skip a page before reading it, so a deleted one is dropped after.
    const inLanguage = pagesInLanguage(withoutDuplicateText(without(crawled, input.exclude)), input.locale);
    return keepLanguage(inOrder(inLanguage, selectWebsitePages(inLanguage, { locale: input.locale, limit })), input.locale);
  }

  /**
   * The pages of the site at `url` a read would take, ranked, without
   * scraping any: from its sitemaps, or only the address itself when it has
   * none. Costs no crawling credits.
   */
  async listPages(input: { url: string; limit?: number; locale?: string | null; exclude?: readonly string[] }): Promise<ListedWebsitePages> {
    const url = await assertPublicHttpUrl(input.url);
    const limit = Math.max(1, Math.min(MAX_PAGES, Math.floor(input.limit ?? 50)));
    const listed = await discoverSitemapPages(url, this.fetchText).catch(() => []);
    if (!listed.length) return { pages: [{ url: url.toString(), language: null, lastModified: null }], fromSitemap: false };
    const candidates = without(listed.some((page) => page.url === url.toString()) ? listed : [{ url: url.toString(), language: null, lastModified: null }, ...listed], input.exclude);
    return { pages: selectWebsiteCandidates(candidates, { locale: input.locale, limit }), fromSitemap: true };
  }

  /** Scrapes exactly these pages of the site at `site` in one batch, in their order. Each costs a crawling credit. */
  async scrapePages(input: { site: string; urls: string[]; onProgress?: CrawlProgressListener }): Promise<CrawlPage[]> {
    const site = await assertPublicHttpUrl(input.site);
    const urls = input.urls.slice(0, MAX_PAGES);
    if (!urls.length) return [];
    const deadline = Date.now() + (this.config.timeoutMs ?? 5 * 60_000);
    const scraped = await this.runJob("v2/batch/scrape", { urls, ...SCRAPE_OPTIONS, ignoreInvalidURLs: true }, deadline, urls.length, site, input.onProgress);
    return inOrder(scraped, urls.map((url) => normalizedPageUrl(url) ?? url));
  }

  /** Starts a Firecrawl job, waits for it, and collects its pages across result pages. */
  private async runJob(path: string, body: object, deadline: number, limit: number, site: URL, onProgress?: CrawlProgressListener): Promise<CrawlPage[]> {
    const baseUrl = (this.config.baseUrl ?? "https://api.firecrawl.dev").replace(/\/$/, "");
    const request = async (endpoint: string, payload?: object): Promise<JobResponse> => {
      let response: Response;
      for (let attempt = 1; ; attempt += 1) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Website crawl timed out before completion.");
        response = await fetch(endpoint, {
          method: payload ? "POST" : "GET", redirect: "error",
          headers: { authorization: `Bearer ${this.config.apiKey}`, ...(payload ? { "content-type": "application/json" } : {}) },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
          signal: AbortSignal.timeout(Math.min(30_000, remaining)),
        });
        if (response.ok) break;
        const error = new CrawlRequestError(response.status, retryAfterMs(response));
        const wait = error.retryAfterMs ?? (this.config.retryDelayMs ?? 2000) * 2 ** (attempt - 1);
        if (!error.transient || attempt >= REQUEST_ATTEMPTS || wait > MAX_REQUEST_WAIT_MS || Date.now() + wait >= deadline) throw error;
        await sleep(wait);
      }
      const parsed = await response.json() as JobResponse;
      if (parsed.success === false || ["failed", "cancelled", "canceled"].includes(parsed.status ?? "")) throw new Error("Website crawl failed at the crawling provider.");
      return parsed;
    };
    const started = await request(`${baseUrl}/${path}`, body);
    if (!started.id) throw new Error("Website crawl did not return a job ID.");
    const statusUrl = new URL(`${baseUrl}/${path}/${encodeURIComponent(started.id)}`);
    let payload: JobResponse;
    do {
      payload = await request(statusUrl.toString());
      if (onProgress) reportProgress(payload, limit, onProgress);
      if (payload.status === "completed") break;
      if (payload.status !== "scraping" && payload.status !== "queued") throw new Error("Website crawl returned an unknown job status.");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Website crawl timed out before completion.");
      await sleep(Math.min(this.config.pollIntervalMs ?? 2000, remaining));
    } while (true);

    const pages = new Map<string, CrawlPage>();
    const visited = new Set<string>([statusUrl.toString()]);
    for (;;) {
      for (const page of payload.data ?? []) {
        // A page that answered with an error has left the site.
        if ((page.metadata?.statusCode ?? 200) >= 400) continue;
        const pageUrl = page.metadata?.sourceURL ?? page.metadata?.url ?? site.toString();
        pages.set(pageUrl, { url: pageUrl, ...(page.metadata?.title ? { title: page.metadata.title } : {}), ...(page.metadata?.language ? { language: page.metadata.language } : {}), ...(page.markdown ? { markdown: page.markdown } : {}) });
        if (pages.size >= limit) return [...pages.values()];
      }
      if (!payload.next) return [...pages.values()];
      const next = new URL(payload.next, statusUrl);
      // Keep provider credentials confined to this job, including pagination.
      if (next.origin !== statusUrl.origin || next.pathname !== statusUrl.pathname || next.username || next.password || visited.has(next.toString())) throw new Error("Website crawl returned an invalid pagination URL.");
      visited.add(next.toString());
      if (visited.size > 1000) throw new Error("Website crawl exceeded its pagination limit.");
      payload = await request(next.toString());
    }
  }
}
