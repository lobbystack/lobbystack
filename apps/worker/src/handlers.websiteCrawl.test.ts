import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobEnvelope } from "@lobbystack/contracts";
import { websiteIngestionJobs } from "@lobbystack/db";
import { applySiteLanguageInTransaction, websiteExcludedPageUrls, endFailedWebsiteRefresh, indexCrawledWebsitePage, markKnowledgeDocumentFailed, postWebsiteImportFinishedInTransaction, postWebsiteRefreshedInTransaction, queueDueWebsiteRefreshes, replaceWebsitePagesInTransaction, reuseUnchangedWebsitePage } from "@lobbystack/domain";
import { WebsiteNotFoundError } from "@lobbystack/providers";
import { WEBSITE_NOT_FOUND_ERROR } from "@lobbystack/shared";

const mocks = vi.hoisted(() => ({ updates: [] as Array<{ table: unknown; set: Record<string, unknown> }>, updatesMatchNothing: false }));

/** Every query chains; the import reads as in progress and every update matches a row. */
function query(table?: unknown): unknown {
  const chain: unknown = new Proxy(function () {}, {
    get(_target, property) {
      if (property === "then") return (resolve: (rows: unknown[]) => unknown) => resolve(table && mocks.updatesMatchNothing ? [] : [{ id: "row", revision: 0, status: "processing" }]);
      if (property === "set") return (set: Record<string, unknown>) => { mocks.updates.push({ table, set }); return chain; };
      return () => chain;
    },
  });
  return chain;
}

vi.mock("@lobbystack/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/db")>(),
  enqueueOutbox: vi.fn(),
  withBusinessTransaction: async (_db: unknown, _scope: unknown, callback: (tx: unknown) => unknown) => await callback({ select: () => query(), update: (table: unknown) => query(table) }),
}));
vi.mock("@lobbystack/domain", async (importOriginal) => ({
  ...await importOriginal<typeof import("@lobbystack/domain")>(),
  enqueueKnowledgeDerivedRefresh: vi.fn(),
  indexCrawledWebsitePage: vi.fn(),
  applySiteLanguageInTransaction: vi.fn(async () => true),
  markKnowledgeDocumentFailed: vi.fn(async () => true),
  postWebsiteImportFinishedInTransaction: vi.fn(async () => undefined),
  postWebsiteRefreshedInTransaction: vi.fn(async () => undefined),
  websitePageUrls: vi.fn(async () => new Set(["https://example.com/"])),
  websiteExcludedPageUrls: vi.fn(async () => []),
  recordAiGenerationEvent: vi.fn(async () => undefined),
  websiteCrawlLocale: vi.fn(async () => "en"),
  reuseUnchangedWebsitePage: vi.fn(async () => null),
  replaceWebsitePagesInTransaction: vi.fn(async () => 0),
  endFailedWebsiteRefresh: vi.fn(async () => true),
  queueDueWebsiteRefreshes: vi.fn(async () => ["source"]),
}));

import { handleJob } from "./handlers";

afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); mocks.updates.length = 0; mocks.updatesMatchNothing = false; });

function crawl(): { job: JobEnvelope; documentId: string; dependencies: Parameters<typeof handleJob>[1] & { crawler: { crawl: ReturnType<typeof vi.fn> } } } {
  const documentId = randomUUID();
  const crawler = { crawl: vi.fn(async () => [{ url: "https://example.com/", markdown: "Home" }, { url: "https://example.com/hours", markdown: "Open 9 to 5." }]) };
  const embeddings = { embed: vi.fn(async (values: string[]) => values.map(() => new Array<number>(1536).fill(0.1))) };
  return {
    documentId,
    job: { jobId: randomUUID(), type: "knowledge.crawlWebsite", queue: "bulk", businessId: randomUUID(), payload: { url: "https://example.com/", documentId, revision: 0, websiteIngestionJobId: randomUUID() }, trace: {}, idempotencyKey: `knowledge:${documentId}:crawl`, scheduled: false },
    dependencies: { domain: { db: {} as never }, crawler, embeddings } as never,
  };
}

describe("knowledge.crawlWebsite", () => {
  it("passes on the language of the pages it read", async () => {
    const { job, dependencies } = crawl();
    dependencies.crawler.crawl.mockResolvedValueOnce([{ url: "https://example.com/", markdown: "Accueil", language: "fr-CA" }] as never);
    vi.mocked(indexCrawledWebsitePage).mockResolvedValueOnce({ chunkCount: 1 });

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(applySiteLanguageInTransaction).toHaveBeenCalledWith(expect.anything(), { businessId: job.businessId, locale: "fr" });
  });

  it("tells the bell how many pages a dashboard import read, with no refresh item", async () => {
    const { job, documentId, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(postWebsiteImportFinishedInTransaction).toHaveBeenCalledWith(expect.anything(), { businessId: job.businessId, documentId, websiteIngestionJobId: job.payload.websiteIngestionJobId, revision: 0, url: "https://example.com/", pages: 2 });
    expect(postWebsiteRefreshedInTransaction).not.toHaveBeenCalled();
  });

  it("posts nothing for an onboarding or demo import, which has no document", async () => {
    const { job, dependencies } = crawl();
    const { documentId: _documentId, revision: _revision, ...payload } = job.payload;
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });

    await expect(handleJob({ ...job, payload }, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(postWebsiteImportFinishedInTransaction).not.toHaveBeenCalled();
  });

  it("leaves the language alone when the pages don't settle it", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(applySiteLanguageInTransaction).not.toHaveBeenCalled();
  });

  it("keeps the pages that indexed when another page fails, without crawling again", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockRejectedValueOnce(new Error("Embedding provider timed out.")).mockResolvedValueOnce({ chunkCount: 1 });

    await expect(handleJob(job, dependencies, { isFinalAttempt: false })).resolves.toMatchObject({ status: "completed" });
    expect(dependencies.crawler.crawl).toHaveBeenCalledTimes(1);
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
    expect(mocks.updates.find((update) => update.table === websiteIngestionJobs && update.set.status === "completed")?.set).toMatchObject({ indexedCount: 1, errorCount: 1 });
  });

  it("retries the job when every page fails, since that points at an outage", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockRejectedValue(new Error("Embedding provider timed out."));

    await expect(handleJob(job, dependencies, { isFinalAttempt: false })).rejects.toThrow("Embedding provider timed out.");
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
  });

  it("fails the import on the last attempt when no page indexed", async () => {
    const { job, documentId, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockRejectedValue(new Error("Embedding provider timed out."));

    await expect(handleJob(job, dependencies, { isFinalAttempt: true })).resolves.toMatchObject({ status: "completed" });
    expect(markKnowledgeDocumentFailed).toHaveBeenCalledWith(dependencies.domain, expect.objectContaining({ documentId, error: "We couldn't index any page of this website.", websiteImport: { url: "https://example.com/" } }));
    expect(postWebsiteImportFinishedInTransaction).not.toHaveBeenCalled();
  });

  it("tries the crawl again later when the crawling provider rate-limits it", async () => {
    const { job, dependencies } = crawl();
    dependencies.crawler.crawl.mockRejectedValue(Object.assign(new Error("Website crawl failed with status 429."), { transient: true, retryAfterMs: 90_000 }));

    const result = await handleJob(job, dependencies, { isFinalAttempt: true, queuedAtMs: Date.now() });
    expect(result).toMatchObject({ status: "deferred" });
    expect((result as { retryAt: Date }).retryAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 89_000);
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
  });

  it("fails the import once a rate limit outlasts the retry window", async () => {
    const { job, documentId, dependencies } = crawl();
    const error = Object.assign(new Error("Website crawl failed with status 429."), { transient: true });
    dependencies.crawler.crawl.mockRejectedValue(error);

    await expect(handleJob(job, dependencies, { isFinalAttempt: true, queuedAtMs: Date.now() - 30 * 60_000 })).rejects.toThrow(error);
    expect(markKnowledgeDocumentFailed).toHaveBeenCalledWith(dependencies.domain, expect.objectContaining({ documentId, error: "Website crawling failed.", websiteImport: { url: "https://example.com/" } }));
  });

  it("fails the import on the first attempt when the website's host doesn't exist, without throwing", async () => {
    const { job, documentId, dependencies } = crawl();
    dependencies.crawler.crawl.mockRejectedValue(new WebsiteNotFoundError());

    await expect(handleJob(job, dependencies, { isFinalAttempt: false, queuedAtMs: Date.now() })).resolves.toMatchObject({ status: "completed", entityId: documentId });
    expect(dependencies.crawler.crawl).toHaveBeenCalledTimes(1);
    expect(markKnowledgeDocumentFailed).toHaveBeenCalledExactlyOnceWith(dependencies.domain, expect.objectContaining({ documentId, error: WEBSITE_NOT_FOUND_ERROR, websiteImport: { url: "https://example.com/" } }));
  });

  it("fails a demo's crawl on the first attempt when the website's host doesn't exist", async () => {
    const { job, dependencies } = crawl();
    const { documentId: _documentId, revision: _revision, ...payload } = job.payload;
    dependencies.crawler.crawl.mockRejectedValue(new WebsiteNotFoundError());

    await expect(handleJob({ ...job, payload }, dependencies, { isFinalAttempt: false, queuedAtMs: Date.now() })).resolves.toMatchObject({ status: "completed" });
    expect(mocks.updates.filter((update) => update.table === websiteIngestionJobs).at(-1)?.set).toMatchObject({ status: "failed", lastError: WEBSITE_NOT_FOUND_ERROR });
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
  });

  it("leaves a website as it was when its weekly read finds the host gone", async () => {
    const { job, documentId, dependencies } = crawl();
    dependencies.crawler.crawl.mockRejectedValue(new WebsiteNotFoundError());

    await expect(handleJob({ ...job, payload: { ...job.payload, refresh: true } }, dependencies, { isFinalAttempt: false, queuedAtMs: Date.now() })).resolves.toMatchObject({ status: "completed" });
    expect(endFailedWebsiteRefresh).toHaveBeenCalledExactlyOnceWith(dependencies.domain, { businessId: job.businessId, documentId, expectedRevision: 0, error: WEBSITE_NOT_FOUND_ERROR });
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
  });

  it("tries the crawl again when DNS didn't answer", async () => {
    const { job, dependencies } = crawl();
    const error = Object.assign(new Error("getaddrinfo EAI_AGAIN example.com"), { code: "EAI_AGAIN" });
    dependencies.crawler.crawl.mockRejectedValue(error);

    await expect(handleJob(job, dependencies, { isFinalAttempt: false, queuedAtMs: Date.now() })).rejects.toBe(error);
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
  });

  it("marks a demo's crawl unavailable when this deployment has no crawler, so the demo can publish without it", async () => {
    const { job, dependencies } = crawl();
    const { documentId: _documentId, revision: _revision, ...payload } = job.payload;

    await expect(handleJob({ ...job, payload }, { ...dependencies, crawler: undefined } as never, { isFinalAttempt: true })).resolves.toMatchObject({ status: "skipped" });
    expect(mocks.updates.find((update) => update.table === websiteIngestionJobs)?.set).toMatchObject({ status: "unavailable", lastError: "Website crawling is not configured." });
  });

  it("reads the site in the business's language", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });

    await handleJob({ ...job, payload: { ...job.payload, limit: 320 } }, dependencies);
    expect(dependencies.crawler.crawl).toHaveBeenCalledWith({ url: "https://example.com/", locale: "en", limit: 320, onProgress: expect.any(Function) });
  });

  it("writes the pages fetched so far while the provider reads the site, at most once every few seconds", async () => {
    const { job, dependencies } = crawl();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });
    const crawling = () => mocks.updates.filter((update) => update.table === websiteIngestionJobs && update.set.status === "crawling").map((update) => [update.set.importedCount, update.set.expectedCount]);
    const seen: unknown[][] = [];
    dependencies.crawler.crawl.mockImplementationOnce((async ({ onProgress }: { onProgress: (progress: { fetched: number; total: number }) => void }) => {
      onProgress({ fetched: 1, total: 10 });
      await vi.waitFor(() => expect(crawling()).toHaveLength(2));
      // Too soon after the last write: dropped.
      onProgress({ fetched: 4, total: 10 });
      vi.advanceTimersByTime(3000);
      onProgress({ fetched: 7, total: 10 });
      await vi.waitFor(() => expect(crawling()).toHaveLength(3));
      seen.push(...crawling());
      return [{ url: "https://example.com/", markdown: "Home" }];
    }) as never);

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    // The read starts with no count, then climbs before a single page is indexed.
    expect(seen).toEqual([[0, null], [1, 10], [7, 10]]);
    const indexing = mocks.updates.findIndex((update) => update.table === websiteIngestionJobs && update.set.status === "indexing");
    expect(indexing).toBeGreaterThan(mocks.updates.findLastIndex((update) => update.table === websiteIngestionJobs && update.set.status === "crawling"));
  });

  it("stops before indexing when a progress write finds the read cancelled", async () => {
    const { job, dependencies } = crawl();
    dependencies.crawler.crawl.mockImplementationOnce((async ({ onProgress }: { onProgress: (progress: { fetched: number; total: number }) => void }) => {
      mocks.updatesMatchNothing = true;
      onProgress({ fetched: 1, total: 10 });
      return [{ url: "https://example.com/", markdown: "Home" }];
    }) as never);

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "skipped" });
    expect(indexCrawledWebsitePage).not.toHaveBeenCalled();
    expect(reuseUnchangedWebsitePage).not.toHaveBeenCalled();
  });

  it("replaces the website's pages with the ones the read selected", async () => {
    const { job, documentId, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(replaceWebsitePagesInTransaction).toHaveBeenCalledWith(expect.anything(), { businessId: job.businessId, documentId, selectedUrls: ["https://example.com/", "https://example.com/hours"] });
  });

  it("drops script text a scrape left in a page before it's chunked", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });
    dependencies.crawler.crawl.mockResolvedValueOnce([{ url: "https://example.com/hours", markdown: "self.__next_f.push([1,\"5:[\\\"$\\\",\\\"$L1a\\\",null,{}]\"])\n\nOpen 9 to 5.\n\n(function(a){try{document.documentElement.classList.add(localStorage.getItem(a))}catch(e){}})(\"theme\");" }] as never);

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(reuseUnchangedWebsitePage).toHaveBeenCalledWith(dependencies.domain, expect.objectContaining({ text: "Open 9 to 5." }));
    expect((dependencies as unknown as { embeddings: { embed: ReturnType<typeof vi.fn> } }).embeddings.embed).toHaveBeenCalledWith(["Open 9 to 5."], expect.anything());
  });

  it("reads the website again without the pages someone deleted from it", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });
    vi.mocked(websiteExcludedPageUrls).mockResolvedValueOnce(["https://example.com/hours"]);

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(dependencies.crawler.crawl).toHaveBeenCalledWith(expect.objectContaining({ exclude: ["https://example.com/hours"] }));
    // Even a crawler that read it anyway doesn't bring it back.
    expect(reuseUnchangedWebsitePage).toHaveBeenCalledTimes(1);
    expect(replaceWebsitePagesInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ selectedUrls: ["https://example.com/"] }));
  });

  it("keeps a page whose text hasn't changed without embedding it again", async () => {
    const { job, dependencies } = crawl();
    vi.mocked(reuseUnchangedWebsitePage).mockResolvedValueOnce({ chunkCount: 3 });
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });

    await expect(handleJob(job, dependencies)).resolves.toMatchObject({ status: "completed", entityId: expect.stringMatching(/:4$/) });
    expect(reuseUnchangedWebsitePage).toHaveBeenCalledWith(dependencies.domain, expect.objectContaining({ sourceUrl: "https://example.com/", text: "Home", sourceRevision: 0 }));
    // Only the changed page reaches the embedding provider.
    expect(indexCrawledWebsitePage).toHaveBeenCalledTimes(1);
    expect((dependencies as unknown as { embeddings: { embed: ReturnType<typeof vi.fn> } }).embeddings.embed).toHaveBeenCalledWith(["Open 9 to 5."], expect.anything());
  });

  it("tells the bell what a weekly read changed, and leaves the website as it was when it fails", async () => {
    const { job, documentId, dependencies } = crawl();
    const refresh = { ...job, payload: { ...job.payload, refresh: true } };
    vi.mocked(indexCrawledWebsitePage).mockResolvedValue({ chunkCount: 1 });
    vi.mocked(replaceWebsitePagesInTransaction).mockResolvedValueOnce(2);
    // The home page was there and changed; the hours page is new; two pages left the site.
    await expect(handleJob(refresh, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(postWebsiteImportFinishedInTransaction).not.toHaveBeenCalled();
    expect(postWebsiteRefreshedInTransaction).toHaveBeenCalledExactlyOnceWith(expect.anything(), { businessId: job.businessId, documentId, revision: 0, url: "https://example.com/", updated: 1, added: 1, removed: 2 });

    // A page whose text hasn't changed doesn't count.
    vi.mocked(postWebsiteRefreshedInTransaction).mockClear();
    vi.mocked(reuseUnchangedWebsitePage).mockResolvedValueOnce({ chunkCount: 3 });
    await expect(handleJob(refresh, dependencies)).resolves.toMatchObject({ status: "completed" });
    expect(postWebsiteRefreshedInTransaction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ updated: 0, added: 1, removed: 0 }));

    vi.mocked(postWebsiteRefreshedInTransaction).mockClear();
    dependencies.crawler.crawl.mockRejectedValueOnce(new Error("Website crawl failed with status 401."));
    await expect(handleJob(refresh, dependencies, { isFinalAttempt: true })).rejects.toThrow("401");
    expect(postWebsiteRefreshedInTransaction).not.toHaveBeenCalled();
    expect(endFailedWebsiteRefresh).toHaveBeenCalledWith(dependencies.domain, { businessId: job.businessId, documentId, expectedRevision: 0, error: "Website crawling failed." });
    expect(markKnowledgeDocumentFailed).not.toHaveBeenCalled();
  });
});

describe("knowledge.refreshWebsites", () => {
  it("queues the business's websites whose weekly slot came", async () => {
    const { job, dependencies } = crawl();
    await expect(handleJob({ ...job, type: "knowledge.refreshWebsites", queue: "maintenance", payload: {} }, dependencies)).resolves.toMatchObject({ status: "completed", entityId: `${job.businessId}:1` });
    expect(queueDueWebsiteRefreshes).toHaveBeenCalledWith(dependencies.domain, { businessId: job.businessId });
  });
});

