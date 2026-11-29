import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { billingAccounts, businesses, createDatabaseClient, knowledgeChunks, knowledgeDocuments, outboxMessages, users, websiteIngestionJobs, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { fullCrawlPageLimit, getKnowledgeStorageLimitBytes, ONBOARDING_CRAWL_PAGE_LIMIT } from "@lobbystack/shared";

import { createKnowledgeDocumentInTransaction, deleteKnowledgeDocument, hashContent, searchKnowledgeEvidence, websiteExcludedPageUrls } from "./knowledge";
import { createBusiness } from "./tenancy";
import { queueDueWebsiteRefreshes, replaceWebsitePagesInTransaction, reuseUnchangedWebsitePage, WEBSITE_REFRESH_INTERVAL_MS } from "./websiteCrawls";

// Website reads against PostgreSQL under RLS: which pages a read replaces,
// which it keeps, its page limit, the weekly refresh and search ranking. Each
// test runs in a transaction that rolls back.

// Explicit opt-in only; never fall back to DATABASE_URL or load an env file.
const testUrl = process.env.LOBBYSTACK_RELIABILITY_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Website crawl integration tests require a dedicated local test database.");
  }
}
const client = testUrl ? createDatabaseClient("lobbystack_migrator", { DATABASE_URL: testUrl }) : undefined;
afterAll(async () => { await client?.pool.end(); });

async function rollbackTest(run: (tx: DatabaseTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  await expect(client!.db.transaction(async (tx) => {
    await run(tx);
    throw rollback;
  })).rejects.toBe(rollback);
}

async function as(tx: DatabaseTransaction, role: "lobbystack_app" | "lobbystack_worker" | null) {
  await tx.execute(sql`reset role`);
  if (role) await tx.execute(sql.raw(`set local role ${role}`));
}

const FINGERPRINT = "test-embedding-model";

async function seed(tx: DatabaseTransaction, plan: "free_cloud" | "starter" = "starter") {
  const userId = randomUUID();
  await tx.insert(users).values({ id: userId, email: `${userId}@example.invalid`, normalizedEmail: `${userId}@example.invalid`, name: "Sam Owner" });
  await as(tx, "lobbystack_app");
  const context = { db: tx as unknown as Database };
  const { businessId } = await createBusiness(context, { userId, name: "Harbor Dental", timezone: "UTC", businessType: "dental" });
  await as(tx, null);
  if (plan !== "free_cloud") await tx.insert(billingAccounts).values({ businessId, billingKey: `business:${businessId}`, plan, subscriptionState: "active" }).onConflictDoUpdate({ target: billingAccounts.businessId, set: { plan, subscriptionState: "active" } });
  const document = async (input: { sourceUrl: string | null; text: string; sourceType?: string; status?: string; active?: boolean; websiteDocumentId?: string | null; title?: string }) => {
    const [row] = await tx.insert(knowledgeDocuments).values({ businessId, title: input.title ?? input.sourceUrl ?? "notes.pdf", sourceType: input.sourceType ?? "website", sourceUrl: input.sourceUrl, status: input.status ?? "indexed", active: input.active ?? true, websiteDocumentId: input.websiteDocumentId ?? null, contentHash: hashContent(input.text) }).returning({ id: knowledgeDocuments.id, revision: knowledgeDocuments.revision });
    await tx.insert(knowledgeChunks).values({ businessId, documentId: row!.id, sequence: 0, content: input.text, contentHash: hashContent(input.text), embedding: new Array<number>(1536).fill(0.1), embeddingFingerprint: FINGERPRINT, embeddingStatus: "completed" });
    return row!;
  };
  const website = async (sourceUrl: string, readAt = new Date()) => {
    const root = await document({ sourceUrl, text: "Harbor Dental home", status: "processing" });
    await tx.insert(websiteIngestionJobs).values({ businessId, rootDocumentId: root.id, websiteUrl: sourceUrl, provider: "firecrawl", status: "completed", pageLimit: 320, updatedAt: readAt });
    return root;
  };
  return { context, businessId, userId, document, website };
}

const ids = async (tx: DatabaseTransaction, businessId: string) => (await tx.select({ url: knowledgeDocuments.sourceUrl, active: knowledgeDocuments.active }).from(knowledgeDocuments).where(eq(knowledgeDocuments.businessId, businessId))).sort((a, b) => String(a.url).localeCompare(String(b.url)));

describe.skipIf(!testUrl)("a website read replaces the website's pages", () => {
  it("deletes the pages it didn't select, keeps a turned-off page off, and leaves files and other sites alone", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, document, website } = await seed(tx);
      const root = await website("https://harbor.example/");
      await document({ sourceUrl: "https://harbor.example/pricing", text: "Cleanings cost $120.", websiteDocumentId: root.id });
      await document({ sourceUrl: "https://harbor.example/about", text: "Founded in 1998.", websiteDocumentId: root.id, active: false });
      await document({ sourceUrl: "https://harbor.example/blog/old-post", text: "An old post.", websiteDocumentId: root.id });
      await document({ sourceUrl: "https://harbor.example/fr/tarifs", text: "Les nettoyages coûtent 120 $.", websiteDocumentId: root.id });
      // Saved before pages were linked to their website: still the website's.
      await document({ sourceUrl: "https://www.harbor.example/gone", text: "A page that left the site." });
      await document({ sourceUrl: null, sourceType: "upload", text: "Insurance we take." });
      await document({ sourceUrl: "https://other.example/pricing", text: "Another site." });

      await as(tx, "lobbystack_worker");
      const removed = await replaceWebsitePagesInTransaction(context.db as unknown as DatabaseTransaction, { businessId, documentId: root.id, selectedUrls: ["https://harbor.example/", "https://harbor.example/pricing", "https://harbor.example/about"] });
      await as(tx, null);

      expect(removed).toBe(3);
      expect(await ids(tx, businessId)).toEqual([
        { url: "https://harbor.example/", active: true },
        { url: "https://harbor.example/about", active: false },
        { url: "https://harbor.example/pricing", active: true },
        { url: "https://other.example/pricing", active: true },
        { url: null, active: true },
      ]);
      // The page count matches the selection: the import's own page and the two linked to it.
      const pages = await tx.select({ id: knowledgeDocuments.id }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, businessId), eq(knowledgeDocuments.websiteDocumentId, root.id)));
      expect(pages).toHaveLength(2);
    });
  });

  it("keeps an unchanged page's chunks, and indexes a changed one or one embedded with another model", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, document, website } = await seed(tx);
      const root = await website("https://harbor.example/");
      const pricing = await document({ sourceUrl: "https://harbor.example/pricing", text: "Cleanings cost $120.", websiteDocumentId: root.id });
      const [source] = await tx.select({ revision: knowledgeDocuments.revision }).from(knowledgeDocuments).where(eq(knowledgeDocuments.id, root.id));
      const input = { businessId, documentId: root.id, sourceRevision: source!.revision, sourceUrl: "https://harbor.example/pricing", title: "Pricing | Harbor", text: "Cleanings cost $120.", embeddingFingerprint: FINGERPRINT };

      await as(tx, "lobbystack_worker");
      await expect(reuseUnchangedWebsitePage(context, input)).resolves.toEqual({ chunkCount: 1 });
      await expect(reuseUnchangedWebsitePage(context, { ...input, text: "Cleanings cost $130." })).resolves.toBeNull();
      await expect(reuseUnchangedWebsitePage(context, { ...input, embeddingFingerprint: "another-model" })).resolves.toBeNull();
      await expect(reuseUnchangedWebsitePage(context, { ...input, sourceRevision: source!.revision + 1 })).resolves.toBeNull();
      await as(tx, null);
      const [page] = await tx.select({ title: knowledgeDocuments.title }).from(knowledgeDocuments).where(eq(knowledgeDocuments.id, pricing.id));
      expect(page?.title).toBe("Pricing | Harbor");
    });
  });
});

describe.skipIf(!testUrl)("a website read's page limit", () => {
  it.each([["free_cloud", 64], ["starter", 320]] as const)("follows the %s plan's knowledge storage", async (plan, limit) => {
    await rollbackTest(async (tx) => {
      const { businessId } = await seed(tx, plan);
      const full = await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Harbor", sourceUrl: "https://harbor.example/" });
      const sample = await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Shop", sourceUrl: "https://shop.harbor.example/", sample: true });
      const limits = Object.fromEntries((await tx.select({ id: websiteIngestionJobs.rootDocumentId, pageLimit: websiteIngestionJobs.pageLimit }).from(websiteIngestionJobs).where(eq(websiteIngestionJobs.businessId, businessId))).map((row) => [row.id, row.pageLimit]));
      expect(limits).toEqual({ [full]: limit, [sample]: ONBOARDING_CRAWL_PAGE_LIMIT });
    });
  });
});

describe.skipIf(!testUrl)("the weekly website refresh", () => {
  it("queues each website once its slot comes, as a quiet read at the plan's limit", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, website } = await seed(tx);
      const now = new Date();
      const stale = await website("https://harbor.example/", new Date(now.getTime() - WEBSITE_REFRESH_INTERVAL_MS - 60_000));
      const fresh = await website("https://shop.harbor.example/", new Date(now.getTime() - 60_000));
      const off = await website("https://old.harbor.example/", new Date(now.getTime() - 2 * WEBSITE_REFRESH_INTERVAL_MS));
      for (const id of [stale.id, fresh.id, off.id]) await tx.update(knowledgeDocuments).set({ status: "indexed" }).where(eq(knowledgeDocuments.id, id));
      await tx.update(knowledgeDocuments).set({ sourceActive: false }).where(eq(knowledgeDocuments.id, off.id));

      await as(tx, "lobbystack_worker");
      await expect(queueDueWebsiteRefreshes(context, { businessId, now })).resolves.toEqual([stale.id]);
      // Queued once: the website is being read now.
      await expect(queueDueWebsiteRefreshes(context, { businessId, now })).resolves.toEqual([]);
      await as(tx, null);

      const [job] = await tx.select({ payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "knowledge.crawlWebsite"), eq(outboxMessages.aggregateId, stale.id)));
      expect(job?.payload).toMatchObject({ documentId: stale.id, refresh: true, limit: 320 });
    });
  });

  it("reads at the source's own limit, cut to the plan's when the plan shrank, so a sample stays a sample", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, website } = await seed(tx);
      const now = new Date();
      // Read at Pro's 500 pages before the business moved to Starter, or as onboarding's sample.
      const earlier = await website("https://harbor.example/", new Date(now.getTime() - WEBSITE_REFRESH_INTERVAL_MS - 60_000));
      const sampled = await website("https://shop.harbor.example/", new Date(now.getTime() - WEBSITE_REFRESH_INTERVAL_MS - 60_000));
      await tx.update(websiteIngestionJobs).set({ pageLimit: 500 }).where(eq(websiteIngestionJobs.rootDocumentId, earlier.id));
      await tx.update(websiteIngestionJobs).set({ pageLimit: ONBOARDING_CRAWL_PAGE_LIMIT }).where(eq(websiteIngestionJobs.rootDocumentId, sampled.id));
      for (const id of [earlier.id, sampled.id]) await tx.update(knowledgeDocuments).set({ status: "indexed" }).where(eq(knowledgeDocuments.id, id));

      await as(tx, "lobbystack_worker");
      const queued = await queueDueWebsiteRefreshes(context, { businessId, now });
      await as(tx, null);
      expect(queued.sort()).toEqual([earlier.id, sampled.id].sort());
      const jobs = await tx.select({ id: outboxMessages.aggregateId, payload: outboxMessages.payload }).from(outboxMessages).where(and(eq(outboxMessages.businessId, businessId), eq(outboxMessages.topic, "knowledge.crawlWebsite")));
      const starter = fullCrawlPageLimit(getKnowledgeStorageLimitBytes("starter"));
      expect(Object.fromEntries(jobs.map((job) => [job.id, job.payload.limit]))).toEqual({ [earlier.id]: starter, [sampled.id]: ONBOARDING_CRAWL_PAGE_LIMIT });
    });
  });

  it("leaves the websites of a business on Free as they are", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, website } = await seed(tx, "free_cloud");
      const now = new Date();
      const stale = await website("https://harbor.example/", new Date(now.getTime() - WEBSITE_REFRESH_INTERVAL_MS - 60_000));
      await tx.update(knowledgeDocuments).set({ status: "indexed" }).where(eq(knowledgeDocuments.id, stale.id));
      await as(tx, "lobbystack_worker");
      await expect(queueDueWebsiteRefreshes(context, { businessId, now })).resolves.toEqual([]);
      await as(tx, null);
    });
  });
});

describe.skipIf(!testUrl)("search across a website's pages", () => {
  it("ranks the pricing page above blog posts about prices, with one language copy per page", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, document, website } = await seed(tx);
      const root = await website("https://harbor.example/");
      for (let index = 0; index < 8; index += 1) await document({ sourceUrl: `https://harbor.example/blog/competitor-${index}-price`, text: `Competitor ${index} price. Their price, our price, every price compared.`, websiteDocumentId: root.id });
      await document({ sourceUrl: "https://harbor.example/fr/pricing", text: "Price en français : un nettoyage coûte 120 $.", websiteDocumentId: root.id });
      await document({ sourceUrl: "https://harbor.example/pricing", text: "Price list. Price: a cleaning is $120.", websiteDocumentId: root.id });

      await as(tx, "lobbystack_worker");
      const result = await searchKnowledgeEvidence(context, { businessId, query: "What is the price?" });
      await as(tx, null);

      expect(result.matches[0]?.sourceUrl).toBe("https://harbor.example/pricing");
      expect(result.matches.map((match) => match.sourceUrl)).not.toContain("https://harbor.example/fr/pricing");
    });
  });
});

describe.skipIf(!testUrl)("the business's website", () => {
  const websiteOf = async (tx: DatabaseTransaction, businessId: string) => (await tx.select({ websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, businessId)))[0]?.websiteUrl ?? null;

  it("stays when a set-up business adds another site, even from a request that says it's onboarding", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await seed(tx);
      await tx.update(businesses).set({ onboardingStage: "complete", websiteUrl: "https://lobbystack.example/" }).where(eq(businesses.id, businessId));
      await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Docs", sourceUrl: "https://docs.lobbystack.example/" });
      await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Help", sourceUrl: "https://help.lobbystack.example/", onboarding: true });
      await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Shop", sourceUrl: "https://shop.lobbystack.example/", sample: true });
      expect(await websiteOf(tx, businessId)).toBe("https://lobbystack.example/");
    });
  });

  it("stays when a business on its website step adds a site from the knowledge page, or through the API once it has one", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await seed(tx);
      await tx.update(businesses).set({ onboardingStage: "website", websiteUrl: "https://lobbystack.example/" }).where(eq(businesses.id, businessId));
      await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Docs", sourceUrl: "https://docs.lobbystack.example/" });
      await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Shop", sourceUrl: "https://shop.lobbystack.example/", sample: true });
      expect(await websiteOf(tx, businessId)).toBe("https://lobbystack.example/");
    });
  });

  it("is what onboarding's website page sends on the website step, or the API's first site for a business with none", async () => {
    await rollbackTest(async (tx) => {
      const { businessId } = await seed(tx);
      await tx.update(businesses).set({ onboardingStage: "website", websiteUrl: "https://old.example/" }).where(eq(businesses.id, businessId));
      await createKnowledgeDocumentInTransaction(tx, { businessId, title: "Harbor", sourceUrl: "https://harbor.example/", onboarding: true });
      expect(await websiteOf(tx, businessId)).toBe("https://harbor.example/");

      const other = (await seed(tx)).businessId;
      await tx.update(businesses).set({ onboardingStage: "website", websiteUrl: null }).where(eq(businesses.id, other));
      await createKnowledgeDocumentInTransaction(tx, { businessId: other, title: "Harbor", sourceUrl: "https://harbor.example/", sample: true });
      expect(await websiteOf(tx, other)).toBe("https://harbor.example/");
    });
  });
});

describe.skipIf(!testUrl)("pages someone deleted from a website", () => {
  it("stay out of the website's later reads: a linked page, and an older one of its host", async () => {
    await rollbackTest(async (tx) => {
      const { context, businessId, userId, document, website } = await seed(tx);
      const root = await website("https://harbor.example/");
      const linked = await document({ sourceUrl: "https://harbor.example/api-reference/calls?v=2", text: "GET /calls", websiteDocumentId: root.id });
      const older = await document({ sourceUrl: "https://www.harbor.example/changelog", text: "Version 2." });
      const kept = await document({ sourceUrl: "https://harbor.example/pricing", text: "Cleanings cost $120.", websiteDocumentId: root.id });

      await as(tx, "lobbystack_app");
      await deleteKnowledgeDocument(context, { userId, businessId, documentId: linked.id });
      await deleteKnowledgeDocument(context, { userId, businessId, documentId: older.id });
      await as(tx, "lobbystack_worker");
      expect(await websiteExcludedPageUrls(context, { businessId, documentId: root.id })).toEqual(["https://harbor.example/api-reference/calls?v=2", "https://www.harbor.example/changelog"]);

      // A read that leaves a page out isn't someone deleting it.
      await as(tx, null);
      await replaceWebsitePagesInTransaction(tx, { businessId, documentId: root.id, selectedUrls: ["https://harbor.example/"] });
      expect((await tx.select({ id: knowledgeDocuments.id }).from(knowledgeDocuments).where(eq(knowledgeDocuments.id, kept.id)))).toEqual([]);
      await as(tx, "lobbystack_worker");
      expect(await websiteExcludedPageUrls(context, { businessId, documentId: root.id })).toHaveLength(2);

      // Deleting the website itself takes its list with it.
      await as(tx, "lobbystack_app");
      await deleteKnowledgeDocument(context, { userId, businessId, documentId: root.id });
      await as(tx, "lobbystack_worker");
      expect(await websiteExcludedPageUrls(context, { businessId, documentId: root.id })).toEqual([]);
    });
  });
});
