import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { billingAccounts, businesses, createDatabaseClient, knowledgeChunks, knowledgeDocuments, outboxMessages, websiteIngestionJobs, websiteRefreshBudgets, type Database, type DatabaseTransaction } from "@lobbystack/db";

import { queueDueWebsiteRefreshes } from "./websiteCrawls";
import { loadStoredWebsitePages, refreshesWebsites, reserveWebsiteRefreshPages, saveWebsitePageSignals, stopWebsiteRefreshesToday } from "./websiteRefresh";

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Website refresh integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

async function rollbackTest(run: (tx: DatabaseTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  try {
    await client!.db.transaction(async (tx) => {
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

const asWorker = async (tx: DatabaseTransaction) => { await tx.execute(sql`set local role lobbystack_worker`); return { db: tx as unknown as Database }; };

/** A business with a website read a week ago at `pageLimit` pages: its home page and a pricing page. */
async function seed(tx: DatabaseTransaction, input: { plan?: string | null; subscriptionState?: string | null; status?: string; pageLimit?: number; sourceStatus?: string } = {}) {
  const businessId = randomUUID();
  await tx.insert(businesses).values({ id: businessId, slug: businessId, name: "Refresh test", timezone: "UTC", businessType: "test", status: input.status ?? "active" });
  if (input.plan !== null) await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan: input.plan ?? "starter", subscriptionState: input.subscriptionState === undefined ? "active" : input.subscriptionState });
  // Mid-read, as during its refresh.
  const [source] = await tx.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title: "Site", sourceUrl: "https://example.com/", status: "processing" }).returning();
  const [pricing] = await tx.insert(knowledgeDocuments).values({ businessId, sourceType: "website", title: "Pricing", sourceUrl: "https://example.com/pricing", status: "indexed", websiteDocumentId: source!.id }).returning();
  await tx.insert(knowledgeChunks).values({ businessId, documentId: pricing!.id, sequence: 0, content: "A checkup costs $80.", contentHash: "a" });
  // The source reads as indexed for the eligibility tests, and as mid-read for the signals test.
  await tx.update(knowledgeDocuments).set({ status: input.sourceStatus ?? "indexed" }).where(eq(knowledgeDocuments.id, source!.id));
  await tx.insert(websiteIngestionJobs).values({ businessId, rootDocumentId: source!.id, websiteUrl: "https://example.com/", provider: "firecrawl", status: "completed", pageLimit: input.pageLimit ?? 64, updatedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) });
  return { businessId, sourceId: source!.id, pricingId: pricing!.id };
}

const later = () => new Date(Date.now() + 8 * 24 * 60 * 60_000);

describe.skipIf(!client)("website refresh against PostgreSQL", () => {
  it("shares one daily page budget across businesses, and stops the day on a 402", async () => {
    await rollbackTest(async (tx) => {
      const now = new Date("2031-03-04T10:00:00Z");
      const context = await asWorker(tx);
      expect(await reserveWebsiteRefreshPages(context, { pages: 6, cap: 10, now })).toBe(6);
      expect(await reserveWebsiteRefreshPages(context, { pages: 6, cap: 10, now })).toBe(4);
      expect(await reserveWebsiteRefreshPages(context, { pages: 1, cap: 10, now })).toBe(0);
      // A new UTC day starts again from nothing.
      const tomorrow = new Date("2031-03-05T00:30:00Z");
      expect(await reserveWebsiteRefreshPages(context, { pages: 3, cap: 10, now: tomorrow })).toBe(3);
      await stopWebsiteRefreshesToday(context, { now: tomorrow });
      expect(await reserveWebsiteRefreshPages(context, { pages: 1, cap: 10, now: tomorrow })).toBe(0);
      expect(await reserveWebsiteRefreshPages(context, { pages: 5, cap: 0, now: new Date("2031-03-06T00:00:00Z") })).toBe(0);
      await tx.execute(sql`reset role`);
      expect(await tx.select({ day: websiteRefreshBudgets.day, pagesSent: websiteRefreshBudgets.pagesSent }).from(websiteRefreshBudgets).where(sql`${websiteRefreshBudgets.day} in ('2031-03-04', '2031-03-05')`).orderBy(websiteRefreshBudgets.day)).toEqual([{ day: "2031-03-04", pagesSent: 10 }, { day: "2031-03-05", pagesSent: 3 }]);
    });
  });

  it("keeps each page's validators and fingerprint, and a 304 keeps the stored fingerprint", async () => {
    await rollbackTest(async (tx) => {
      const { businessId, sourceId } = await seed(tx, { sourceStatus: "processing" });
      const context = await asWorker(tx);
      const now = new Date("2031-03-04T10:00:00Z");
      await saveWebsitePageSignals(context, { businessId, now, pages: [{ url: "https://example.com/pricing", etag: "\"v1\"", lastModified: "Tue, 04 Mar 2031 09:00:00 GMT", sitemapLastmod: "2031-03-01T00:00:00.000Z", fingerprint: "f".repeat(64), textLength: 20, scraped: true }] });
      await saveWebsitePageSignals(context, { businessId, now: new Date("2031-03-11T10:00:00Z"), pages: [{ url: "https://example.com/pricing#top", sitemapLastmod: null }] });
      const pages = await loadStoredWebsitePages(context, { businessId, documentId: sourceId });
      expect(pages.get("https://example.com/pricing")).toMatchObject({ etag: "\"v1\"", lastModified: "Tue, 04 Mar 2031 09:00:00 GMT", sitemapLastmod: null, fingerprint: "f".repeat(64), textLength: 20, scrapedAt: now, storedLength: "A checkup costs $80.".length });
      // The source's own page counts while it's mid-read.
      expect(pages.get("https://example.com/")).toMatchObject({ fingerprint: null, scrapedAt: null, storedLength: 0 });
      await tx.execute(sql`reset role`);
      expect((await tx.select({ checkedAt: knowledgeDocuments.pageCheckedAt }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.sourceUrl, "https://example.com/pricing"), eq(knowledgeDocuments.businessId, businessId))))[0]?.checkedAt).toEqual(new Date("2031-03-11T10:00:00Z"));
    });
  });

  it("refreshes websites of active businesses on a live plan or trial only", async () => {
    await rollbackTest(async (tx) => {
      const paying = await seed(tx);
      const trial = await seed(tx, { subscriptionState: "trialing" });
      const free = await seed(tx, { plan: "free_cloud", subscriptionState: null });
      const canceled = await seed(tx, { subscriptionState: "canceled" });
      const none = await seed(tx, { plan: null });
      const archived = await seed(tx, { status: "archived" });
      const context = await asWorker(tx);
      const eligible = async (id: string) => await refreshesWebsites(context, { businessId: id });
      expect([await eligible(paying.businessId), await eligible(trial.businessId), await eligible(free.businessId), await eligible(canceled.businessId), await eligible(none.businessId), await eligible(archived.businessId)]).toEqual([true, true, false, false, false, false]);
      expect(await queueDueWebsiteRefreshes(context, { businessId: free.businessId, now: later() })).toEqual([]);
      expect(await queueDueWebsiteRefreshes(context, { businessId: paying.businessId, now: later() })).toEqual([paying.sourceId]);
    });
  });

  it("refreshes a sampled website as a sample", async () => {
    await rollbackTest(async (tx) => {
      const sampled = await seed(tx, { pageLimit: 10 });
      const context = await asWorker(tx);
      expect(await queueDueWebsiteRefreshes(context, { businessId: sampled.businessId, now: later() })).toEqual([sampled.sourceId]);
      await tx.execute(sql`reset role`);
      expect((await tx.select({ pageLimit: websiteIngestionJobs.pageLimit }).from(websiteIngestionJobs).where(eq(websiteIngestionJobs.rootDocumentId, sampled.sourceId)))[0]?.pageLimit).toBe(10);
      const [queued] = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, sampled.businessId), eq(outboxMessages.topic, "knowledge.crawlWebsite")));
      expect(queued?.payload).toMatchObject({ limit: 10, refresh: true });
    });
  });
});
