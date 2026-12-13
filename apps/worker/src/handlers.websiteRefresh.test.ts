import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { endFailedWebsiteRefresh, indexCrawledWebsitePage, postWebsiteRefreshedInTransaction, recordWebsiteRefreshed, replaceWebsitePagesInTransaction, reserveWebsiteRefreshPages, saveWebsitePageSignals, stopWebsiteRefreshesToday, type StoredWebsitePage , websiteExcludedPageUrls } from "@lobbystack/domain";
import { pageTextFingerprint } from "@lobbystack/providers/crawling/pageChanges";
import { WebsiteNotFoundError } from "@lobbystack/providers/crawling/urlSafety";
import { WEBSITE_NOT_FOUND_ERROR } from "@lobbystack/shared";

/** Every query chains; the refresh's source reads as in progress and every update matches a row. */
function query(): unknown {
  const chain: unknown = new Proxy(function () {}, {
    get(_target, property) {
      if (property === "then") return (resolve: (rows: unknown[]) => unknown) => resolve([{ id: "row", revision: stored.revision, status: "processing" }]);
      if (property === "set") return (set: Record<string, unknown>) => { stored.updates.push(set); return chain; };
      return () => chain;
    },
  });
  return chain;
}

const stored = vi.hoisted(() => ({ pages: new Map<string, unknown>(), updates: [] as Array<Record<string, unknown>>, revision: 0 }));

vi.mock("@lobbystack/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/db")>(),
  enqueueOutbox: vi.fn(),
  withBusinessTransaction: async (_db: unknown, _scope: unknown, callback: (tx: unknown) => unknown) => await callback({ select: () => query(), update: () => query() }),
}));
vi.mock("@lobbystack/domain", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/domain")>(),
  enqueueKnowledgeDerivedRefresh: vi.fn(),
  indexCrawledWebsitePage: vi.fn(async () => ({ chunkCount: 1 })),
  postWebsiteRefreshedInTransaction: vi.fn(async () => undefined),
  websiteCrawlLocale: vi.fn(async () => "en"),
  reuseUnchangedWebsitePage: vi.fn(async () => null),
  replaceWebsitePagesInTransaction: vi.fn(async () => 0),
  endFailedWebsiteRefresh: vi.fn(async () => true),
  loadStoredWebsitePages: vi.fn(async () => stored.pages),
  saveWebsitePageSignals: vi.fn(async () => undefined),
  reserveWebsiteRefreshPages: vi.fn(async (_context: unknown, input: { pages: number }) => input.pages),
  stopWebsiteRefreshesToday: vi.fn(async () => undefined),
  recordWebsiteRefreshed: vi.fn(async () => undefined),
  postWebsiteImportFinishedInTransaction: vi.fn(async () => undefined),
  applySiteLanguageInTransaction: vi.fn(async () => true),
  websiteExcludedPageUrls: vi.fn(async () => []),
}));

import { handleJob } from "./handlers";

afterEach(() => { vi.clearAllMocks(); stored.pages.clear(); stored.updates.length = 0; stored.revision = 0; });

const html = (text: string) => `<html><body><main><p>${text}</p></main></body></html>`;
const fingerprint = (text: string) => pageTextFingerprint(html(text)).fingerprint;
const row = (url: string, overrides: Partial<StoredWebsitePage> = {}): StoredWebsitePage => ({ url, etag: null, lastModified: null, sitemapLastmod: null, fingerprint: fingerprint(`text of ${url}`), textLength: 20, scrapedAt: new Date("2026-11-20T00:00:00Z"), updatedAt: new Date("2026-11-20T00:00:00Z"), storedLength: 200, ...overrides });

/** A weekly refresh of example.com, whose sitemap lists `listed`, and whose pages read as `site` says. */
function refresh(listed: Array<{ url: string; lastModified?: string | null }>, site: Record<string, { status?: number; text?: string; etag?: string }>) {
  const documentId = randomUUID();
  const crawler = {
    crawl: vi.fn(async () => []),
    listPages: vi.fn(async () => ({ pages: listed.map((page) => ({ lastModified: null, ...page })), fromSitemap: true })),
    scrapePages: vi.fn(async ({ urls }: { urls: string[] }) => urls.map((url) => ({ url, title: url, markdown: `New text of ${url}` }))),
  };
  const pageFetcher = vi.fn(async (url: string, conditional?: { ifNoneMatch?: string | null }) => {
    const page = site[url];
    if (!page) return null;
    if (page.etag && conditional?.ifNoneMatch === page.etag) return { url, status: 304, contentType: "text/html", body: "" };
    return { url, status: page.status ?? 200, contentType: "text/html", body: html(page.text ?? ""), ...(page.etag ? { etag: page.etag } : {}) };
  });
  const embeddings = { embed: vi.fn(async (values: string[]) => values.map(() => new Array<number>(1536).fill(0.1))) };
  const job: JobEnvelope = { jobId: randomUUID(), type: "knowledge.crawlWebsite", queue: "bulk", businessId: randomUUID(), payload: { url: "https://example.com/", documentId, revision: 0, websiteIngestionJobId: randomUUID(), limit: 10, refresh: true }, trace: {}, idempotencyKey: `knowledge:${documentId}:retry:0`, scheduled: false };
  return { job, crawler, pageFetcher, dependencies: { domain: { db: {} as never }, crawler, embeddings, pageFetcher } as never };
}

const counts = () => vi.mocked(recordWebsiteRefreshed).mock.calls[0]![1].counts;
const home = "https://example.com/";
const pricing = "https://example.com/pricing";
const hours = "https://example.com/hours";
const team = "https://example.com/team";
const blog = "https://example.com/blog";

describe("weekly website refresh", () => {
  it("writes the scrape's progress while the provider reads the changed pages", async () => {
    const { job, crawler, dependencies } = refresh([{ url: home }, { url: blog }], { [home]: { text: "Home" }, [blog]: { text: "A new post." } });
    crawler.scrapePages.mockImplementationOnce((async ({ urls, onProgress }: { urls: string[]; onProgress: (progress: { fetched: number; total: number }) => void }) => {
      onProgress({ fetched: 1, total: urls.length });
      await vi.waitFor(() => expect(stored.updates).toContainEqual(expect.objectContaining({ status: "crawling", importedCount: 1, expectedCount: 2 })));
      return urls.map((url) => ({ url, title: url, markdown: `New text of ${url}` }));
    }) as never);
    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
  });

  it("stops before indexing when a progress write finds the read replaced", async () => {
    const { job, crawler, dependencies } = refresh([{ url: home }, { url: blog }], { [home]: { text: "Home" }, [blog]: { text: "A new post." } });
    crawler.scrapePages.mockImplementationOnce((async ({ urls, onProgress }: { urls: string[]; onProgress: (progress: { fetched: number; total: number }) => void }) => {
      // Someone started another read of the website.
      stored.revision = 1;
      onProgress({ fetched: 1, total: urls.length });
      return urls.map((url) => ({ url, title: url, markdown: `New text of ${url}` }));
    }) as never);
    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "skipped" });
    expect(indexCrawledWebsitePage).not.toHaveBeenCalled();
    expect(postWebsiteRefreshedInTransaction).not.toHaveBeenCalled();
    expect(stored.updates).not.toContainEqual(expect.objectContaining({ status: "completed" }));
  });

  it("sends only new and changed pages to the crawling provider, and tells the bell what changed", async () => {
    for (const url of [home, pricing, hours, team]) stored.pages.set(url, row(url, url === hours ? { etag: "\"h1\"" } : {}));
    const { job, crawler, dependencies } = refresh(
      [{ url: home }, { url: pricing, lastModified: "2026-11-10T00:00:00.000Z" }, { url: hours }, { url: team }, { url: blog }],
      { [home]: { text: `text of ${home}` }, [hours]: { etag: "\"h1\"" }, [team]: { text: "Our team grew." }, [blog]: { text: "A new post." } },
    );
    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    // The pricing page's lastmod is older than its last read, hours answered 304, home's text is the same.
    expect(crawler.scrapePages).toHaveBeenCalledWith({ site: home, urls: [team, blog], onProgress: expect.any(Function) });
    expect(crawler.crawl).not.toHaveBeenCalled();
    expect(counts()).toMatchObject({ checked: 5, scraped: 2, deferred: 0, skipped: { lastmod: 1, not_modified: 1, fingerprint: 1 } });
    expect(postWebsiteRefreshedInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ updated: 1, added: 1, removed: 0 }));
    // Each page keeps what this refresh saw, and the two read again are marked scraped.
    const saved = vi.mocked(saveWebsitePageSignals).mock.calls[0]![1].pages;
    expect(saved.filter((page) => page.scraped).map((page) => page.url)).toEqual([team, blog]);
    expect(saved.find((page) => page.url === team)).toMatchObject({ fingerprint: fingerprint("Our team grew.") });
  });

  it("neither checks nor reads a page someone deleted from the website, wherever the sitemap lists it", async () => {
    for (const url of [home]) stored.pages.set(url, row(url));
    vi.mocked(websiteExcludedPageUrls).mockResolvedValueOnce(["https://example.com/team"]);
    const { job, crawler, pageFetcher, dependencies } = refresh([{ url: home }, { url: "https://www.example.com/team/" }, { url: blog }], { [home]: { text: `text of ${home}` }, [blog]: { text: "A new post." } });
    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(crawler.listPages).toHaveBeenCalledWith(expect.objectContaining({ exclude: ["https://example.com/team"] }));
    expect(crawler.scrapePages).toHaveBeenCalledWith({ site: home, urls: [blog], onProgress: expect.any(Function) });
    expect(pageFetcher.mock.calls.map(([url]) => url)).not.toContain("https://www.example.com/team/");
  });

  it("scrapes nothing and posts no bell item when nothing changed", async () => {
    for (const url of [home, pricing]) stored.pages.set(url, row(url));
    const { job, crawler, dependencies } = refresh([{ url: home }, { url: pricing }], { [home]: { text: `text of ${home}` }, [pricing]: { text: `text of ${pricing}` } });
    await handleJob(job, dependencies);
    expect(crawler.scrapePages).not.toHaveBeenCalled();
    expect(reserveWebsiteRefreshPages).toHaveBeenCalledWith(expect.anything(), { pages: 0 });
    expect(postWebsiteRefreshedInTransaction).not.toHaveBeenCalled();
    expect(counts()).toMatchObject({ checked: 2, scraped: 0, skipped: { fingerprint: 2 } });
  });

  it("removes a page the sitemap dropped, and keeps the home page", async () => {
    for (const url of [home, pricing, hours]) stored.pages.set(url, row(url));
    const { job, dependencies } = refresh([{ url: pricing }], { [pricing]: { text: `text of ${pricing}` } });
    await handleJob(job, dependencies);
    expect(replaceWebsitePagesInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ selectedUrls: [pricing] }));
  });

  it("sends no more than today's budget allows, and keeps the rest marked as changed", async () => {
    for (const url of [home, pricing]) stored.pages.set(url, row(url));
    vi.mocked(reserveWebsiteRefreshPages).mockResolvedValueOnce(1);
    const { job, crawler, dependencies } = refresh([{ url: home }, { url: pricing }], { [home]: { text: "Home changed." }, [pricing]: { text: "Prices changed." } });
    await handleJob(job, dependencies);
    expect(crawler.scrapePages).toHaveBeenCalledWith({ site: home, urls: [home], onProgress: expect.any(Function) });
    expect(counts()).toMatchObject({ scraped: 1, deferred: 1 });
    // The page left for later keeps its old fingerprint, so the next refresh sees the change again.
    expect(vi.mocked(saveWebsitePageSignals).mock.calls[0]![1].pages.map((page) => page.url)).toEqual([home]);
  });

  it("stops today's refreshes quietly when the crawling account is out of credits", async () => {
    stored.pages.set(home, row(home));
    const { job, crawler, dependencies } = refresh([{ url: home }], { [home]: { text: "Home changed." } });
    crawler.scrapePages.mockRejectedValueOnce(Object.assign(new Error("Website crawl failed with status 402."), { status: 402, outOfCredits: true, transient: false }));
    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(stopWebsiteRefreshesToday).toHaveBeenCalled();
    expect(endFailedWebsiteRefresh).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ expectedRevision: 0 }));
    expect(postWebsiteRefreshedInTransaction).not.toHaveBeenCalled();
    expect(saveWebsitePageSignals).not.toHaveBeenCalled();
    expect(counts()).toMatchObject({ outOfCredits: true, scraped: 0 });
  });
  it("leaves the website as it was, without throwing, when its host no longer exists", async () => {
    stored.pages.set(home, row(home));
    const { job, crawler, dependencies } = refresh([{ url: home }], {});
    crawler.listPages.mockRejectedValueOnce(new WebsiteNotFoundError());
    await expect(handleJob(job, dependencies, { isFinalAttempt: false })).resolves.toMatchObject({ status: "completed" });
    expect(endFailedWebsiteRefresh).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ expectedRevision: 0, error: WEBSITE_NOT_FOUND_ERROR }));
    expect(crawler.scrapePages).not.toHaveBeenCalled();
    expect(postWebsiteRefreshedInTransaction).not.toHaveBeenCalled();
    expect(replaceWebsitePagesInTransaction).not.toHaveBeenCalled();
  });

  it("keeps what each page of an import looks like, so its first refresh can compare", async () => {
    const { job, crawler, dependencies } = refresh([], { [home]: { text: "Welcome.", etag: "\"w1\"" }, [pricing]: { status: 500 } });
    crawler.crawl.mockResolvedValueOnce([{ url: home, title: "Home", markdown: "Welcome." }, { url: pricing, title: "Pricing", markdown: "A checkup costs $80." }] as never);
    await handleJob({ ...job, payload: { ...job.payload, refresh: false } }, dependencies);
    expect(crawler.listPages).not.toHaveBeenCalled();
    expect(vi.mocked(saveWebsitePageSignals).mock.calls[0]![1].pages).toEqual([
      { url: home, scraped: true, etag: "\"w1\"", lastModified: null, fingerprint: fingerprint("Welcome."), textLength: "Welcome.".length },
      { url: pricing, scraped: true },
    ]);
  });
});
