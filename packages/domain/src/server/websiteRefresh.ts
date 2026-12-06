import { and, eq, sql } from "drizzle-orm";

import { businesses, knowledgeDocuments, websiteRefreshBudgets, withBusinessTransaction } from "@lobbystack/db";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import type { DomainContext } from "./context";
import { loadEntitlement } from "./entitlement";
import { recordProductEventBestEffort } from "./productEvents";
import { websitePageUrl } from "./websiteCrawls";

// The weekly refresh of a website sends a page to the crawling provider only
// when it's new or changed. It tells from what costs nothing: the sitemap's
// <lastmod>, a conditional request answered 304, then a fingerprint of the
// page's visible text from a plain request. Imports never go through here.

/** Pages refreshes may send to the crawling provider each UTC day, across every business, unless WEBSITE_REFRESH_DAILY_PAGE_CAP says otherwise. */
export const DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP = 500;

/** A page whose own read shows almost no text, while its stored content is long, is built in the browser: it's scraped again at most this often. */
export const SCRIPT_RENDERED_RESCRAPE_MS = 28 * 24 * 60 * 60_000;
const SCRIPT_RENDERED_MAX_TEXT = 200;
const SCRIPT_RENDERED_MIN_STORED = 1000;

/** The daily page cap for refreshes, from WEBSITE_REFRESH_DAILY_PAGE_CAP: a whole number, 0 to turn refreshes off. */
export function websiteRefreshDailyPageCap(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.WEBSITE_REFRESH_DAILY_PAGE_CAP?.trim();
  if (!value) return DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP;
  const cap = Number(value);
  return Number.isInteger(cap) && cap >= 0 ? cap : DEFAULT_WEBSITE_REFRESH_DAILY_PAGE_CAP;
}

/** What the last read and check of a page saw. */
export type StoredWebsitePage = {
  url: string;
  etag: string | null;
  lastModified: string | null;
  sitemapLastmod: Date | null;
  fingerprint: string | null;
  textLength: number | null;
  scrapedAt: Date | null;
  /** When the row last changed: a page read before scrapes were recorded was read about then. */
  updatedAt: Date;
  /** How much text the crawling provider gave for the page, in characters. */
  storedLength: number;
};

/** What a cheap read of a page said, as the provider's checkWebsitePage returns it. */
export type WebsitePageCheck =
  | { kind: "not_modified" }
  | { kind: "gone" }
  | { kind: "page"; etag: string | null; lastModified: string | null; fingerprint: string; textLength: number }
  | { kind: "unreadable" };

/** Why a page is left as it is. */
export type RefreshSkip = "lastmod" | "not_modified" | "fingerprint" | "script_rendered" | "baseline" | "unreadable";
/** Why a page goes to the crawling provider. */
export type RefreshScrape = "new" | "changed" | "script_rendered";

export type RefreshDecision = { action: "skip"; reason: RefreshSkip } | { action: "scrape"; reason: RefreshScrape } | { action: "remove" };

const lastReadAt = (stored: StoredWebsitePage) => stored.scrapedAt ?? stored.updatedAt;

/**
 * Whether a page needs a check at all: a stored page whose trusted sitemap
 * `<lastmod>` is no later than its last read is left as it is. Null when
 * the page needs its cheap read.
 */
export function refreshBeforeCheck(page: { lastModified?: string | null | undefined }, stored: StoredWebsitePage | undefined): RefreshDecision | null {
  if (!stored || !page.lastModified) return null;
  const lastmod = Date.parse(page.lastModified);
  return Number.isFinite(lastmod) && lastmod <= lastReadAt(stored).getTime() ? { action: "skip", reason: "lastmod" } : null;
}

/** What to do with a page after its cheap read. */
export function refreshAfterCheck(stored: StoredWebsitePage | undefined, check: WebsitePageCheck, now: Date): RefreshDecision {
  if (!stored) return check.kind === "gone" ? { action: "remove" } : { action: "scrape", reason: "new" };
  if (check.kind === "not_modified") return { action: "skip", reason: "not_modified" };
  if (check.kind === "gone") return { action: "remove" };
  if (check.kind === "unreadable") return { action: "skip", reason: "unreadable" };
  // A page built by scripts reads as an empty shell, so its fingerprint can't tell a change.
  if (check.textLength < SCRIPT_RENDERED_MAX_TEXT && stored.storedLength >= SCRIPT_RENDERED_MIN_STORED) {
    return now.getTime() - lastReadAt(stored).getTime() >= SCRIPT_RENDERED_RESCRAPE_MS ? { action: "scrape", reason: "script_rendered" } : { action: "skip", reason: "script_rendered" };
  }
  // A page read before fingerprints were kept gets one now, and is compared from the next refresh on.
  if (!stored.fingerprint) return { action: "skip", reason: "baseline" };
  return check.fingerprint === stored.fingerprint ? { action: "skip", reason: "fingerprint" } : { action: "scrape", reason: "changed" };
}

/** A website's pages as the last read and check left them, by address. */
export async function loadStoredWebsitePages(context: DomainContext, input: { businessId: string; documentId: string }): Promise<Map<string, StoredWebsitePage>> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const rows = await tx.select({
      url: knowledgeDocuments.sourceUrl,
      etag: knowledgeDocuments.pageEtag,
      lastModified: knowledgeDocuments.pageLastModified,
      sitemapLastmod: knowledgeDocuments.pageSitemapLastmod,
      fingerprint: knowledgeDocuments.pageTextFingerprint,
      textLength: knowledgeDocuments.pageTextLength,
      scrapedAt: knowledgeDocuments.pageScrapedAt,
      updatedAt: knowledgeDocuments.updatedAt,
      // Qualified by hand: inside the subquery, a bare "id" would be the chunk's.
      storedLength: sql<number>`coalesce((select sum(length(chunk.content)) from knowledge_chunks chunk where chunk.document_id = "knowledge_documents"."id" and chunk.business_id = "knowledge_documents"."business_id"), 0)::int`,
    }).from(knowledgeDocuments)
      // The source's own page is mid-read while its refresh runs; its other pages count once indexed.
      .where(and(eq(knowledgeDocuments.businessId, input.businessId), sql`(${knowledgeDocuments.id} = ${input.documentId} or (${knowledgeDocuments.websiteDocumentId} = ${input.documentId} and ${knowledgeDocuments.status} = 'indexed'))`));
    const pages = new Map<string, StoredWebsitePage>();
    for (const row of rows) {
      const url = row.url ? websitePageUrl(row.url) : null;
      if (url) pages.set(url, { ...row, url });
    }
    return pages;
  });
}

/** What a read or a check of a page saw, to keep on its row. */
export type WebsitePageSignals = { url: string; etag?: string | null; lastModified?: string | null; sitemapLastmod?: string | null; fingerprint?: string | null; textLength?: number | null; scraped?: boolean };

/**
 * Keeps on each page's row what its read or check saw: its validators, its
 * sitemap date and its text fingerprint, and when it was checked, and
 * scraped when it was. A 304 keeps the stored fingerprint.
 */
export async function saveWebsitePageSignals(context: DomainContext, input: { businessId: string; pages: WebsitePageSignals[]; now?: Date }): Promise<void> {
  if (!input.pages.length) return;
  const now = input.now ?? new Date();
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    for (const page of input.pages) {
      const url = websitePageUrl(page.url);
      if (!url) continue;
      const sitemapLastmod = page.sitemapLastmod && Number.isFinite(Date.parse(page.sitemapLastmod)) ? new Date(page.sitemapLastmod) : null;
      await tx.update(knowledgeDocuments).set({
        pageCheckedAt: now,
        ...(page.etag !== undefined ? { pageEtag: page.etag } : {}),
        ...(page.lastModified !== undefined ? { pageLastModified: page.lastModified } : {}),
        ...(page.sitemapLastmod !== undefined ? { pageSitemapLastmod: sitemapLastmod } : {}),
        ...(page.fingerprint !== undefined ? { pageTextFingerprint: page.fingerprint } : {}),
        ...(page.textLength !== undefined ? { pageTextLength: page.textLength } : {}),
        ...(page.scraped ? { pageScrapedAt: now } : {}),
      }).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceUrl, url)));
    }
  });
}

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/**
 * Takes up to `pages` of today's refresh budget and returns how many it got:
 * none once the day's cap is reached or the crawling provider ran out of
 * credits today. Imports never ask, so they always go first.
 */
export async function reserveWebsiteRefreshPages(context: DomainContext, input: { pages: number; cap?: number; now?: Date }): Promise<number> {
  const cap = input.cap ?? websiteRefreshDailyPageCap();
  const wanted = Math.max(0, Math.floor(input.pages));
  if (!wanted || cap <= 0) return 0;
  const day = utcDay(input.now ?? new Date());
  return await withBusinessTransaction(context.db, { actorType: "worker" }, async (tx) => {
    await tx.insert(websiteRefreshBudgets).values({ day }).onConflictDoNothing();
    const [budget] = await tx.select({ pagesSent: websiteRefreshBudgets.pagesSent, stoppedAt: websiteRefreshBudgets.stoppedAt }).from(websiteRefreshBudgets).where(eq(websiteRefreshBudgets.day, day)).for("update");
    if (!budget || budget.stoppedAt) return 0;
    const granted = Math.max(0, Math.min(wanted, cap - budget.pagesSent));
    if (granted) await tx.update(websiteRefreshBudgets).set({ pagesSent: budget.pagesSent + granted, updatedAt: new Date() }).where(eq(websiteRefreshBudgets.day, day));
    return granted;
  });
}

/** Stops today's refreshes after the crawling provider said the account is out of credits. */
export async function stopWebsiteRefreshesToday(context: DomainContext, input: { now?: Date } = {}): Promise<void> {
  const now = input.now ?? new Date();
  await withBusinessTransaction(context.db, { actorType: "worker" }, async (tx) => {
    await tx.insert(websiteRefreshBudgets).values({ day: utcDay(now), stoppedAt: now }).onConflictDoUpdate({ target: websiteRefreshBudgets.day, set: { stoppedAt: now, updatedAt: now } });
  });
}

/**
 * Whether a business's websites are read again each week: it's active, and
 * on a live plan or trial, or a server with no plans. A canceled, lapsed or
 * archived business keeps its pages as they are.
 */
export async function refreshesWebsites(context: DomainContext, input: { businessId: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [business] = await tx.select({ status: businesses.status }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    if (business?.status !== "active") return false;
    const entitlement = await loadEntitlement(tx, input.businessId);
    return entitlement.live || entitlement.source === "unlimited";
  });
}

/** What one weekly refresh of a website did, for product analytics. Counts only; no addresses. */
export type WebsiteRefreshCounts = { checked: number; skipped: Record<RefreshSkip, number>; scraped: number; removed: number; deferred: number; outOfCredits: boolean };

export function emptyRefreshCounts(): WebsiteRefreshCounts {
  return { checked: 0, skipped: { lastmod: 0, not_modified: 0, fingerprint: 0, script_rendered: 0, baseline: 0, unreadable: 0 }, scraped: 0, removed: 0, deferred: 0, outOfCredits: false };
}

/** Records a weekly refresh of a website: how many pages it checked, skipped by which signal, scraped and removed. */
export async function recordWebsiteRefreshed(context: DomainContext, input: { businessId: string; counts: WebsiteRefreshCounts }): Promise<void> {
  const { counts } = input;
  await recordProductEventBestEffort(context, {
    name: "knowledge.website_refreshed",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: {
      pagesChecked: counts.checked,
      skippedLastmod: counts.skipped.lastmod,
      skippedNotModified: counts.skipped.not_modified,
      skippedFingerprint: counts.skipped.fingerprint,
      skippedScriptRendered: counts.skipped.script_rendered,
      skippedBaseline: counts.skipped.baseline,
      skippedUnreadable: counts.skipped.unreadable,
      pagesScraped: counts.scraped,
      pagesRemoved: counts.removed,
      pagesDeferred: counts.deferred,
      outOfCredits: counts.outOfCredits,
    },
  });
}
