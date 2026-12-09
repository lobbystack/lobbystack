import { afterEach, describe, expect, it, vi } from "vitest";
import { CrawlRequestError, FirecrawlProvider } from "./firecrawl";

vi.mock("./urlSafety", () => ({ assertPublicHttpUrl: async (url: string) => new URL(url) }));

afterEach(() => vi.unstubAllGlobals());

function responses(...payloads: unknown[]) {
  const fetcher = vi.fn();
  for (const payload of payloads) fetcher.mockResolvedValueOnce(new Response(JSON.stringify(payload)));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
// A site with no robots.txt or sitemap, so reads fall back to the link crawl.
const noSitemap = async () => null;
const provider = () => new FirecrawlProvider({ apiKey: "test-key", pollIntervalMs: 0, fetchText: noSitemap });
const page = (url: string, markdown = "Content") => ({ metadata: { sourceURL: url, title: "Page" }, markdown });

describe("FirecrawlProvider", () => {
  it("waits for completion and collects paginated results", async () => {
    const fetcher = responses(
      { success: true, id: "job" },
      { status: "scraping", data: [] },
      { status: "completed", data: [page("https://example.com/")], next: "https://api.firecrawl.dev/v2/crawl/job?skip=1" },
      { status: "completed", data: [page("https://example.com/about", "About us")] },
    );
    expect(await provider().crawl({ url: "https://example.com" })).toEqual([
      { url: "https://example.com/", title: "Page", markdown: "Content" },
      { url: "https://example.com/about", title: "Page", markdown: "About us" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.firecrawl.dev/v2/crawl");
    expect(fetcher.mock.calls[0]?.[1].method).toBe("POST");
    expect(fetcher.mock.calls[1]?.[0]).toBe("https://api.firecrawl.dev/v2/crawl/job");
    expect(fetcher.mock.calls[1]?.[1].method).toBe("GET");
    // The link crawl keeps only each page's main content, as the batch scrape does.
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1].body)).scrapeOptions).toEqual({ formats: ["markdown"], onlyMainContent: true, excludeTags: ["script", "style", "noscript", "template", "nav", "footer"] });
  });

  // Firecrawl's v2 crawl of a site with one page returned it twice, the second time with a query string added.
  it("keeps one page when the link crawl returns the same text under two addresses", async () => {
    responses(
      { id: "job" },
      { status: "completed", data: [page("https://example.com/?fc32940=formats.attributes.attribute-33068791", "Home"), page("https://example.com/", "Home"), page("https://example.com/?page_id=2", "Hours"), { metadata: { sourceURL: "https://example.com/empty" } }] },
    );
    expect((await provider().crawl({ url: "https://example.com" })).map((entry) => entry.url).sort()).toEqual(["https://example.com/", "https://example.com/?page_id=2", "https://example.com/empty"]);
  });

  it("stops at the requested page limit", async () => {
    const fetcher = responses({ id: "job" }, { status: "completed", data: [page("https://example.com/")], next: "https://api.firecrawl.dev/v2/crawl/job?skip=1" });
    expect(await provider().crawl({ url: "https://example.com", limit: 1 })).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(["failed", "cancelled", "canceled"])("rejects a %s job", async (status) => {
    responses({ id: "job" }, { status });
    await expect(provider().crawl({ url: "https://example.com" })).rejects.toThrow("crawling provider");
  });

  it.each(["https://attacker.example/", "https://api.firecrawl.dev/v2/crawl/other", "https://api.firecrawl.dev/v2/crawl/job"])("rejects unsafe or cyclic pagination: %s", async (next) => {
    const fetcher = responses({ id: "job" }, { status: "completed", data: [], next });
    await expect(provider().crawl({ url: "https://example.com" })).rejects.toThrow("invalid pagination URL");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects an unsuccessful start", async () => {
    responses({ success: false });
    await expect(provider().crawl({ url: "https://example.com" })).rejects.toThrow("crawling provider");
  });

  it("requires a job ID", async () => {
    responses({ success: true });
    await expect(provider().crawl({ url: "https://example.com" })).rejects.toThrow("job ID");
  });

  it("rides out a short rate limit without restarting the crawl", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "job" })))
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "completed", data: [page("https://example.com/")] })));
    vi.stubGlobal("fetch", fetcher);
    expect(await provider().crawl({ url: "https://example.com" })).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.filter((call) => call[1].method === "POST")).toHaveLength(1);
  });

  it("hands a long rate limit back to the caller with its Retry-After", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("{}", { status: 429, headers: { "retry-after": "120" } }));
    vi.stubGlobal("fetch", fetcher);
    const error = await provider().crawl({ url: "https://example.com" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CrawlRequestError);
    expect(error).toMatchObject({ status: 429, transient: true, retryAfterMs: 120_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("gives up after a few server errors, and at once on a refusal", async () => {
    const fetcher = vi.fn().mockImplementation(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(new FirecrawlProvider({ apiKey: "test", retryDelayMs: 0, fetchText: noSitemap }).crawl({ url: "https://example.com" })).rejects.toMatchObject({ status: 503, transient: true });
    expect(fetcher).toHaveBeenCalledTimes(3);

    fetcher.mockClear().mockImplementation(async () => new Response("{}", { status: 401 }));
    await expect(provider().crawl({ url: "https://example.com" })).rejects.toMatchObject({ status: 401, transient: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("bounds the overall crawl duration", async () => {
    const fetcher = responses();
    await expect(new FirecrawlProvider({ apiKey: "test", timeoutMs: 0, fetchText: noSitemap }).crawl({ url: "https://example.com" })).rejects.toThrow("timed out");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps the link crawl's pages in the business's language, ranked by kind", async () => {
    responses({ id: "job" }, { status: "completed", data: [
      { metadata: { sourceURL: "https://example.com/blog/post", title: "Post", language: "en" }, markdown: "Post" },
      { metadata: { sourceURL: "https://example.com/fr/tarifs", title: "Tarifs", language: "fr" }, markdown: "Tarifs" },
      { metadata: { sourceURL: "https://example.com/pricing", title: "Pricing", language: "en" }, markdown: "Pricing" },
      { metadata: { sourceURL: "https://example.com", title: "Home", language: "en" }, markdown: "Home" },
    ] });
    expect((await provider().crawl({ url: "https://example.com", locale: "en" })).map((page) => page.url)).toEqual(["https://example.com/pricing", "https://example.com", "https://example.com/blog/post"]);
  });

  it("reports the provider's page counts on every check while the crawl runs", async () => {
    responses(
      { id: "job" },
      { status: "scraping", completed: 0, total: 0, data: [] },
      { status: "scraping", completed: 2, total: 6, data: [] },
      // A link crawl's total grows as it finds links; the counts stop at the limit.
      { status: "scraping", completed: 7, total: 12, data: [] },
      { status: "completed", completed: 10, total: 10, data: [page("https://example.com/")] },
    );
    const onProgress = vi.fn();
    expect(await provider().crawl({ url: "https://example.com", limit: 8, onProgress })).toHaveLength(1);
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { fetched: 0, total: 8 },
      { fetched: 2, total: 6 },
      { fetched: 7, total: 8 },
      { fetched: 8, total: 8 },
    ]);
  });

  it("keeps reading when the progress listener throws, and fails as before when the job does", async () => {
    responses({ id: "job" }, { status: "scraping", completed: 1, total: 2 }, { status: "completed", completed: 2, total: 2, data: [page("https://example.com/")] });
    expect(await provider().crawl({ url: "https://example.com", onProgress: () => { throw new Error("listener"); } })).toHaveLength(1);
    const onProgress = vi.fn();
    responses({ id: "job" }, { status: "scraping", completed: 1, total: 2 }, { status: "failed", completed: 1, total: 2 });
    await expect(provider().crawl({ url: "https://example.com", onProgress })).rejects.toThrow("crawling provider");
    expect(onProgress).toHaveBeenCalledWith({ fetched: 1, total: 2 });
  });

  it("reports nothing when the provider sends no counts", async () => {
    responses({ id: "job" }, { status: "scraping" }, { status: "completed", data: [page("https://example.com/")] });
    const onProgress = vi.fn();
    await provider().crawl({ url: "https://example.com", onProgress });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("drops a page someone deleted from the link crawl's pages", async () => {
    responses({ id: "job" }, { status: "completed", data: [page("https://example.com/"), page("https://www.example.com/hours/")] });
    expect((await provider().crawl({ url: "https://example.com", exclude: ["https://example.com/hours"] })).map((entry) => entry.url)).toEqual(["https://example.com/"]);
  });
});

describe("FirecrawlProvider with a sitemap", () => {
  const sitemap = (urls: string[]) => `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((url) => `<url><loc>${url}</loc></url>`).join("")}</urlset>`;
  const site = (files: Record<string, string>) => vi.fn(async (url: string) => (url in files ? { url, status: 200, contentType: "application/xml", body: files[url]! } : { url, status: 404, contentType: "text/html", body: "Not found" }));

  it("never sends a page someone deleted to the scrape, so it costs nothing and leaves room for another", async () => {
    const fetchText = site({ "https://example.com/sitemap.xml": sitemap(["https://example.com/pricing", "https://example.com/hours", "https://example.com/about"]) });
    const fetcher = responses({ success: true, id: "batch" }, { status: "completed", data: [page("https://example.com/pricing"), page("https://example.com/")] });
    await new FirecrawlProvider({ apiKey: "test-key", pollIntervalMs: 0, fetchText }).crawl({ url: "https://example.com", limit: 3, locale: "en", exclude: ["https://example.com/hours/"] });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1].body)).urls).toEqual(["https://example.com/pricing", "https://example.com/", "https://example.com/about"]);
    const listed = await new FirecrawlProvider({ apiKey: "test-key", fetchText }).listPages({ url: "https://example.com", limit: 10, exclude: ["https://example.com/hours"] });
    expect(listed.pages.map((entry) => entry.url)).not.toContain("https://example.com/hours");
  });

  it("scrapes the sitemap's pages in one batch, pricing first and blog posts last", async () => {
    const fetchText = site({
      "https://example.com/robots.txt": "User-agent: *\nSitemap: https://example.com/sitemap-index.xml",
      "https://example.com/sitemap-index.xml": "<sitemapindex><sitemap><loc>https://example.com/pages.xml</loc></sitemap><sitemap><loc>https://other.example/evil.xml</loc></sitemap></sitemapindex>",
      "https://example.com/pages.xml": sitemap(["https://example.com/blog/a", "https://example.com/about", "https://example.com/pricing", "https://example.com/brochure.pdf", "https://elsewhere.example/pricing"]),
    });
    const fetcher = responses(
      { success: true, id: "batch" },
      { status: "completed", data: [page("https://example.com/blog/a"), page("https://example.com/pricing"), page("https://example.com/")] },
    );
    const pages = await new FirecrawlProvider({ apiKey: "test-key", pollIntervalMs: 0, fetchText }).crawl({ url: "https://example.com", limit: 3, locale: "en" });
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.firecrawl.dev/v2/batch/scrape");
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1].body)) as { urls: string[]; formats: string[] };
    // The home page joins even though the sitemap leaves it out; the PDF, the other site and the third page past the limit don't.
    expect(body.urls).toEqual(["https://example.com/pricing", "https://example.com/", "https://example.com/about"]);
    expect(body).toMatchObject({ formats: ["markdown"], onlyMainContent: true, excludeTags: ["script", "style", "noscript", "template", "nav", "footer"] });
    expect(fetcher.mock.calls[1]?.[0]).toBe("https://api.firecrawl.dev/v2/batch/scrape/batch");
    expect(pages.map((entry) => entry.url)).toEqual(["https://example.com/pricing", "https://example.com/"]);
    expect(fetchText).not.toHaveBeenCalledWith("https://other.example/evil.xml");
  });

  it("reads /sitemap.xml when robots.txt names no sitemap, and keeps only the business's language", async () => {
    const fetchText = site({
      "https://example.com/sitemap.xml": `<urlset xmlns:xhtml="http://www.w3.org/1999/xhtml">
        <url><loc>https://example.com/</loc><xhtml:link rel="alternate" hreflang="en" href="https://example.com/"/><xhtml:link rel="alternate" hreflang="fr" href="https://example.com/fr"/></url>
        <url><loc>https://example.com/fr</loc><xhtml:link rel="alternate" hreflang="en" href="https://example.com/"/><xhtml:link rel="alternate" hreflang="fr" href="https://example.com/fr"/></url>
        <url><loc>https://example.com/pricing</loc><xhtml:link rel="alternate" hreflang="en-US" href="https://example.com/pricing"/></url>
        <url><loc>https://example.com/fr/tarifs</loc><xhtml:link rel="alternate" hreflang="fr-CA" href="https://example.com/fr/tarifs"/></url>
        <url><loc>https://example.com/blog/only-in-english</loc></url>
      </urlset>`,
    });
    const fetcher = responses({ id: "batch" }, { status: "completed", data: [] });
    await new FirecrawlProvider({ apiKey: "test-key", pollIntervalMs: 0, fetchText }).crawl({ url: "https://example.com", locale: "en" });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1].body)).urls).toEqual(["https://example.com/pricing", "https://example.com/", "https://example.com/blog/only-in-english"]);
  });

  it("drops scraped pages that answered with an error or whose html lang is another language", async () => {
    const fetchText = site({ "https://example.com/sitemap.xml": sitemap(["https://example.com/", "https://example.com/gone", "https://example.com/hola"]) });
    responses({ id: "batch" }, { status: "completed", data: [
      page("https://example.com/"),
      { metadata: { sourceURL: "https://example.com/gone", statusCode: 404 }, markdown: "Not found" },
      { metadata: { sourceURL: "https://example.com/hola", language: "es" }, markdown: "Hola" },
    ] });
    const pages = await new FirecrawlProvider({ apiKey: "test-key", pollIntervalMs: 0, fetchText }).crawl({ url: "https://example.com", locale: "en" });
    expect(pages.map((entry) => entry.url)).toEqual(["https://example.com/"]);
  });
});

describe("refresh reads", () => {
  const sitemap = (files: Record<string, string>) => async (url: string) => (files[url] ? { url, status: 200, contentType: "application/xml", body: files[url]! } : null);

  it("lists a site's ranked pages with their lastmod, without scraping any", async () => {
    const fetcher = responses();
    const listing = await new FirecrawlProvider({ apiKey: "test-key", fetchText: sitemap({ "https://example.com/sitemap.xml": "<urlset><url><loc>https://example.com/blog/post</loc><lastmod>2026-09-01</lastmod></url><url><loc>https://example.com/pricing</loc><lastmod>2026-10-01</lastmod></url></urlset>" }) }).listPages({ url: "https://example.com", limit: 2, locale: "en" });
    expect(listing).toEqual({ fromSitemap: true, pages: [{ url: "https://example.com/pricing", language: null, lastModified: "2026-10-01T00:00:00.000Z" }, { url: "https://example.com/", language: null, lastModified: null }] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("lists only the address of a site without a sitemap", async () => {
    expect(await provider().listPages({ url: "https://example.com" })).toEqual({ fromSitemap: false, pages: [{ url: "https://example.com/", language: null, lastModified: null }] });
  });

  it("scrapes exactly the pages it's given, in their order", async () => {
    const fetcher = responses({ id: "job" }, { status: "completed", data: [page("https://example.com/b"), page("https://example.com/a")] });
    expect((await provider().scrapePages({ site: "https://example.com", urls: ["https://example.com/a", "https://example.com/b"] })).map((scraped) => scraped.url)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1].body))).toMatchObject({ urls: ["https://example.com/a", "https://example.com/b"] });
    expect(String(fetcher.mock.calls[0]?.[0])).toBe("https://api.firecrawl.dev/v2/batch/scrape");
  });

  it("reports a batch's progress out of the pages it was given", async () => {
    responses({ id: "job" }, { status: "scraping", completed: 1, total: 2, data: [] }, { status: "completed", completed: 2, total: 2, data: [page("https://example.com/a"), page("https://example.com/b")] });
    const onProgress = vi.fn();
    await provider().scrapePages({ site: "https://example.com", urls: ["https://example.com/a", "https://example.com/b"], onProgress });
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([{ fetched: 1, total: 2 }, { fetched: 2, total: 2 }]);
  });

  it("asks for nothing when there's nothing to scrape", async () => {
    const fetcher = responses();
    expect(await provider().scrapePages({ site: "https://example.com", urls: [] })).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("gives up at once when the account is out of credits", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: "Insufficient credits" }), { status: 402 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(provider().scrapePages({ site: "https://example.com", urls: ["https://example.com/a"] })).rejects.toMatchObject({ status: 402, outOfCredits: true, transient: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});


