import { describe, expect, it } from "vitest";

import { DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP, SCRIPT_RENDERED_RESCRAPE_MS, refreshAfterCheck, refreshBeforeCheck, websiteRefreshDailyPageCap, type StoredWebsitePage } from "./websiteRefresh";

const now = new Date("2026-11-28T12:00:00Z");
const stored = (overrides: Partial<StoredWebsitePage> = {}): StoredWebsitePage => ({
  url: "https://example.com/pricing",
  etag: "\"v1\"",
  lastModified: null,
  sitemapLastmod: null,
  fingerprint: "same",
  textLength: 2400,
  scrapedAt: new Date("2026-11-20T00:00:00Z"),
  updatedAt: new Date("2026-11-20T00:00:00Z"),
  storedLength: 3000,
  ...overrides,
});
const page = (fingerprint: string, textLength = 2400) => ({ kind: "page" as const, etag: "\"v2\"", lastModified: null, fingerprint, textLength });

describe("refreshBeforeCheck", () => {
  it("leaves a page whose sitemap lastmod is no later than its last read", () => {
    expect(refreshBeforeCheck({ lastModified: "2026-11-19T00:00:00.000Z" }, stored())).toEqual({ action: "skip", reason: "lastmod" });
    expect(refreshBeforeCheck({ lastModified: "2026-11-20T00:00:00.000Z" }, stored())).toEqual({ action: "skip", reason: "lastmod" });
  });

  it("checks a page whose lastmod is later, that has none, or that's new", () => {
    expect(refreshBeforeCheck({ lastModified: "2026-11-21T00:00:00.000Z" }, stored())).toBeNull();
    // The provider drops dates it doesn't trust, so they arrive as null.
    expect(refreshBeforeCheck({ lastModified: null }, stored())).toBeNull();
    expect(refreshBeforeCheck({ lastModified: "2026-11-19T00:00:00.000Z" }, undefined)).toBeNull();
  });

  it("dates a page read before scrapes were recorded by its row's last change", () => {
    expect(refreshBeforeCheck({ lastModified: "2026-11-01T00:00:00.000Z" }, stored({ scrapedAt: null, updatedAt: new Date("2026-11-10T00:00:00Z") }))).toEqual({ action: "skip", reason: "lastmod" });
  });
});

describe("refreshAfterCheck", () => {
  it("scrapes a new page, and drops one that's gone", () => {
    expect(refreshAfterCheck(undefined, page("x"), now)).toEqual({ action: "scrape", reason: "new" });
    expect(refreshAfterCheck(undefined, { kind: "gone" }, now)).toEqual({ action: "remove" });
    expect(refreshAfterCheck(stored(), { kind: "gone" }, now)).toEqual({ action: "remove" });
  });

  it("leaves a page the site answered 304 for", () => {
    expect(refreshAfterCheck(stored(), { kind: "not_modified" }, now)).toEqual({ action: "skip", reason: "not_modified" });
  });

  it("compares the text fingerprint", () => {
    expect(refreshAfterCheck(stored(), page("same"), now)).toEqual({ action: "skip", reason: "fingerprint" });
    expect(refreshAfterCheck(stored(), page("other"), now)).toEqual({ action: "scrape", reason: "changed" });
  });

  it("keeps a first fingerprint for a page read before they were kept", () => {
    expect(refreshAfterCheck(stored({ fingerprint: null }), page("first"), now)).toEqual({ action: "skip", reason: "baseline" });
  });

  it("doesn't trust the fingerprint of a page built by scripts, and scrapes it every four weeks", () => {
    expect(refreshAfterCheck(stored(), page("other", 40), now)).toEqual({ action: "skip", reason: "script_rendered" });
    const old = new Date(now.getTime() - SCRIPT_RENDERED_RESCRAPE_MS);
    expect(refreshAfterCheck(stored({ scrapedAt: old }), page("other", 40), now)).toEqual({ action: "scrape", reason: "script_rendered" });
    // A short page whose stored text is short too is just a short page.
    expect(refreshAfterCheck(stored({ storedLength: 300 }), page("other", 40), now)).toEqual({ action: "scrape", reason: "changed" });
  });

  it("leaves a page it couldn't read", () => {
    expect(refreshAfterCheck(stored(), { kind: "unreadable" }, now)).toEqual({ action: "skip", reason: "unreadable" });
  });
});

describe("websiteRefreshDailyPageCap", () => {
  it("reads WEBSITE_REFRESH_DAILY_PAGE_CAP, 0 included, and falls back on anything else", () => {
    expect(websiteRefreshDailyPageCap({})).toBe(DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP);
    expect(websiteRefreshDailyPageCap({ WEBSITE_REFRESH_DAILY_PAGE_CAP: "120" })).toBe(120);
    expect(websiteRefreshDailyPageCap({ WEBSITE_REFRESH_DAILY_PAGE_CAP: "0" })).toBe(0);
    expect(websiteRefreshDailyPageCap({ WEBSITE_REFRESH_DAILY_PAGE_CAP: "-3" })).toBe(DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP);
    expect(websiteRefreshDailyPageCap({ WEBSITE_REFRESH_DAILY_PAGE_CAP: "lots" })).toBe(DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP);
  });
});
