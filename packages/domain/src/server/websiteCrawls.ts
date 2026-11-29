import { createHash } from "node:crypto";

import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { businesses, knowledgeChunks, knowledgeDocuments, websiteIngestionJobs, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { normalizeRuntimeLocale, type RuntimeLocale } from "@lobbystack/shared";

import type { DomainContext } from "./context";
import { hashContent, retryKnowledgeDocumentInTransaction, websiteHost } from "./knowledge";
import { normalizeWebsiteSourceUrl } from "./knowledgeUrl";
import { refreshesWebsites } from "./websiteRefresh";

/** How often the worker reads each website source again. */
export const WEBSITE_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60_000;

// A site read for another reason within this window waits for the next week's slot.
const RECENT_READ_MS = 24 * 60 * 60_000;

/**
 * The language a read of the business's website keeps: the business's own,
 * once someone chose it or onboarding is done. Null while the site's pages
 * still set it, so the read keeps the site's own language.
 */
export async function websiteCrawlLocale(context: DomainContext, input: { businessId: string }): Promise<RuntimeLocale | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [business] = await tx.select({ locale: businesses.defaultLocale, chosen: businesses.defaultLocaleChosen, stage: businesses.onboardingStage }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    return business && (business.chosen || business.stage === "complete") ? normalizeRuntimeLocale(business.locale) : null;
  });
}

/** A page's address as a website's pages are matched by it, or null when it isn't one. */
export function websitePageUrl(value: string): string | null {
  try {
    return normalizeWebsiteSourceUrl(value, { keepQuery: true });
  } catch {
    return null;
  }
}

/**
 * The pages of a website read, by id: those linked to its import, and older
 * pages of the same host and scope saved before pages were linked. Other
 * imports' own documents never count.
 */
async function websitePagesInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string }): Promise<Array<{ id: string; sourceUrl: string | null }>> {
  const [source] = await tx.select({ sourceUrl: knowledgeDocuments.sourceUrl, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1);
  if (!source) return [];
  const host = websiteHost(source.sourceUrl);
  const linked = await tx.select({ id: knowledgeDocuments.id, sourceUrl: knowledgeDocuments.sourceUrl }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.websiteDocumentId, input.documentId), ne(knowledgeDocuments.id, input.documentId)));
  const imports = new Set((await tx.select({ id: websiteIngestionJobs.rootDocumentId }).from(websiteIngestionJobs).where(eq(websiteIngestionJobs.businessId, input.businessId))).map((row) => row.id));
  const unlinked = (await tx.select({ id: knowledgeDocuments.id, sourceUrl: knowledgeDocuments.sourceUrl, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments)
    .where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceType, "website"), isNull(knowledgeDocuments.websiteDocumentId), ne(knowledgeDocuments.id, input.documentId))))
    .filter((page) => (page.agentId ?? null) === (source.agentId ?? null) && host !== null && websiteHost(page.sourceUrl) === host && !imports.has(page.id));
  return [...linked, ...unlinked.map(({ id, sourceUrl }) => ({ id, sourceUrl }))];
}

/** The addresses of a website's pages as it stands, its own included, before a read changes them. */
export async function websitePageUrls(context: DomainContext, input: { businessId: string; documentId: string }): Promise<Set<string>> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [source] = await tx.select({ sourceUrl: knowledgeDocuments.sourceUrl }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1);
    const urls = [source?.sourceUrl ?? null, ...(await websitePagesInTransaction(tx, input)).map((page) => page.sourceUrl)];
    return new Set(urls.flatMap((url) => (url ? [websitePageUrl(url) ?? url] : [])));
  });
}

/**
 * After a read of a website, deletes its pages the read didn't select,
 * including pages that left the site. The pages it read keep their own
 * switch, so one an operator turned off stays off. Text entries, files and
 * other websites are untouched. Returns how many pages went.
 */
export async function replaceWebsitePagesInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string; selectedUrls: string[] }): Promise<number> {
  const selected = new Set(input.selectedUrls.map(websitePageUrl).filter((url): url is string => url !== null));
  const stale = (await websitePagesInTransaction(tx, input)).filter((page) => !page.sourceUrl || !selected.has(websitePageUrl(page.sourceUrl) ?? page.sourceUrl)).map((page) => page.id);
  if (!stale.length) return 0;
  await tx.delete(knowledgeChunks).where(and(eq(knowledgeChunks.businessId, input.businessId), inArray(knowledgeChunks.documentId, stale)));
  await tx.delete(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), inArray(knowledgeDocuments.id, stale)));
  return stale.length;
}

/**
 * Keeps a crawled page whose text hasn't changed since its last read, without
 * indexing or embedding it again: the title follows the page, and the page
 * joins its website if it hadn't. Null when the page is new, changed, held
 * by another scope, or its chunks aren't embedded with the current
 * embedding model, so the caller indexes it as usual.
 */
export async function reuseUnchangedWebsitePage(context: DomainContext, input: { businessId: string; documentId: string; sourceRevision: number; sourceUrl: string; title: string; text: string; embeddingFingerprint?: string | undefined }): Promise<{ chunkCount: number } | null> {
  const url = websitePageUrl(input.sourceUrl);
  if (!url) return null;
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [source] = await tx.select({ id: knowledgeDocuments.id, status: knowledgeDocuments.status, revision: knowledgeDocuments.revision, agentId: knowledgeDocuments.agentId, websiteDocumentId: knowledgeDocuments.websiteDocumentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1);
    if (!source || source.status !== "processing" || source.revision !== input.sourceRevision) return null;
    const [page] = await tx.select({ id: knowledgeDocuments.id, status: knowledgeDocuments.status, contentHash: knowledgeDocuments.contentHash, agentId: knowledgeDocuments.agentId, websiteDocumentId: knowledgeDocuments.websiteDocumentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceUrl, url))).limit(1).for("update");
    if (!page || (page.agentId ?? null) !== (source.agentId ?? null) || page.contentHash !== hashContent(input.text)) return null;
    // The import's own page is mid-read; any other page must be searchable as it stands.
    if (page.id !== source.id && page.status !== "indexed") return null;
    const [chunks] = await tx.select({
      total: sql<number>`count(*)::int`,
      embedded: sql<number>`count(*) filter (where ${knowledgeChunks.embedding} is not null and ${knowledgeChunks.embeddingStatus} = 'completed'${input.embeddingFingerprint ? sql` and ${knowledgeChunks.embeddingFingerprint} = ${input.embeddingFingerprint}` : sql``})::int`,
    }).from(knowledgeChunks).where(and(eq(knowledgeChunks.businessId, input.businessId), eq(knowledgeChunks.documentId, page.id)));
    if (!chunks?.total || chunks.embedded !== chunks.total) return null;
    const websiteDocumentId = source.websiteDocumentId ?? source.id;
    await tx.update(knowledgeDocuments).set({ title: input.title, error: null, updatedAt: new Date(), ...(page.id !== source.id && !page.websiteDocumentId ? { websiteDocumentId } : {}) }).where(and(eq(knowledgeDocuments.id, page.id), eq(knowledgeDocuments.businessId, input.businessId)));
    return { chunkCount: chunks.total };
  });
}

/**
 * A weekly read that failed leaves the website as it was: searchable, with
 * the pages it had, and no bell item. The next week's read tries again.
 */
export async function endFailedWebsiteRefresh(context: DomainContext, input: { businessId: string; documentId: string; expectedRevision: number; error: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [document] = await tx.update(knowledgeDocuments).set({ status: "indexed", processingProgress: 100, error: null, revision: input.expectedRevision + 1, updatedAt: new Date() })
      .where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.status, "processing"), eq(knowledgeDocuments.revision, input.expectedRevision)))
      .returning({ id: knowledgeDocuments.id });
    if (!document) return false;
    await tx.update(websiteIngestionJobs).set({ status: "completed", lastError: input.error, updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.businessId, input.businessId), eq(websiteIngestionJobs.rootDocumentId, input.documentId)));
    return true;
  });
}

/**
 * The start of a website's refresh slot at or before now. Each source gets a
 * fixed point in the week from a hash of its id, so a business's websites,
 * and every business's, spread across the week.
 */
export function websiteRefreshSlotStart(sourceId: string, now: Date): Date {
  const offset = parseInt(createHash("sha256").update(sourceId).digest("hex").slice(0, 12), 16) % WEBSITE_REFRESH_INTERVAL_MS;
  const since = (((now.getTime() - offset) % WEBSITE_REFRESH_INTERVAL_MS) + WEBSITE_REFRESH_INTERVAL_MS) % WEBSITE_REFRESH_INTERVAL_MS;
  return new Date(now.getTime() - since);
}

/** True when a website last read at lastReadAt is due its weekly read. */
export function websiteRefreshDue(sourceId: string, lastReadAt: Date, now: Date): boolean {
  return lastReadAt < websiteRefreshSlotStart(sourceId, now) && now.getTime() - lastReadAt.getTime() >= RECENT_READ_MS;
}

/**
 * Queues the weekly read of each of the business's website sources whose
 * slot has come: a read that finished, of a source that's on, for a business
 * that refreshesWebsites allows. A sampled site is read as a sample again.
 * Returns the sources it queued.
 */
export async function queueDueWebsiteRefreshes(context: DomainContext, input: { businessId: string; now?: Date }): Promise<string[]> {
  const now = input.now ?? new Date();
  // Weekly reads cost crawling credits, so only a business that's active and paying, or trying a plan, gets them.
  if (!(await refreshesWebsites(context, { businessId: input.businessId }))) return [];
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const sources = await tx.select({ id: knowledgeDocuments.id, readAt: websiteIngestionJobs.updatedAt, pageLimit: websiteIngestionJobs.pageLimit })
      .from(websiteIngestionJobs)
      .innerJoin(knowledgeDocuments, and(eq(knowledgeDocuments.id, websiteIngestionJobs.rootDocumentId), eq(knowledgeDocuments.businessId, websiteIngestionJobs.businessId)))
      .where(and(eq(websiteIngestionJobs.businessId, input.businessId), eq(websiteIngestionJobs.status, "completed"), eq(knowledgeDocuments.sourceType, "website"), eq(knowledgeDocuments.status, "indexed"), eq(knowledgeDocuments.sourceActive, true)));
    const queued: string[] = [];
    for (const source of sources) {
      if (!websiteRefreshDue(source.id, source.readAt, now)) continue;
      // The source's own limit: a sample stays a sample, and only an expand reads the rest.
      if (await retryKnowledgeDocumentInTransaction(tx, { businessId: input.businessId, documentId: source.id, refresh: true, crawlLimit: source.pageLimit ?? undefined })) queued.push(source.id);
    }
    return queued;
  });
}
