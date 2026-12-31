import { createHash } from "node:crypto";

import { and, asc, desc, eq, ilike, inArray, isNull, lt, ne, notInArray, sql } from "drizzle-orm";

import { agentRules, agents, businessContextSnapshots, businesses, businessHours, closures, defaultAgentOf, enqueueOutbox, inOrder, knowledgeChunks, knowledgeDocuments, knowledgeSnippets, phoneNumbers, services, staffServiceAssignments, storageObjects, websiteIngestionJobs, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { defaultGreeting, fullCrawlPageLimit, getKnowledgeStorageLimitBytes, normalizeAppointmentChangePolicy, normalizeBookingMode, normalizeAgentVoice, normalizeRuntimeLocale, normalizeStaffFirstMode, normalizeTransferMode, ONBOARDING_CRAWL_PAGE_LIMIT, runtimeLocales, servicePriceFromColumns, stageAfterWebsite, storedPronunciations, websitePricingSegments, type AgentRuleSummary, type BusinessContextSnapshot, type KnowledgeSnippet, type SnapshotAgent } from "@lobbystack/shared";
import { agentInstructions, buildBusinessContextSnapshot, MAX_KNOWLEDGE_SNIPPETS_PER_SNAPSHOT, snapshotRules } from "../snapshot";
import { countKnowledgeTokens, fuseKnowledgeRanks, isPriceQuestion, isPricingPassage, KNOWLEDGE_PASSAGES_PER_SECTION, KNOWLEDGE_SEARCH_TOKEN_BUDGET, knowledgeLexicalQueries, knowledgeQueryTerms, splitToByteBudget, splitToTokenBudget, withinKnowledgeBudget, knowledgeLookupResult, rankKnowledgeEntries, rerankedLookupResult, type KnowledgeEntry, type KnowledgeLookupMatch, type KnowledgePassage } from "../knowledgeRanking";

import { requireBusinessAdmin, requireBusinessMembership } from "../authz";
import { postBusinessNotificationInTransaction, resolveBusinessNotificationsInTransaction } from "./businessNotifications";
import type { DomainContext } from "./context";
import { normalizeWebsiteSourceUrl } from "./knowledgeUrl";
import { getMeter } from "@lobbystack/telemetry/node";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";
import { moveOnboardingStageInTransaction } from "./onboarding";
import { recordProductEventBestEffort } from "./productEvents";
import { enqueueKnowledgeDerivedRefresh } from "./businessHours";
import { pausedAgentIds, requireActiveAgentInTransaction } from "./agents";
import { listBookableEmployees, loadStaffSchedules } from "./employees";
import { loadEntitlement } from "./entitlement";
import { resolveBusinessBillingPlan } from "./contentRetentionPolicy";
import { resolveSmsSender } from "./smsSender";
import { documentInScope, knowledgeScopeFor, snippetInScope, type KnowledgeScope } from "./knowledgeScope";
import { isWebsiteImportStalled, websiteImportDispatchSql, type WebsiteImportDispatch } from "./websiteImportHealth";

const ragMeter = getMeter("lobbystack-rag");
const searchDuration = ragMeter.createHistogram("rag.search.duration_ms", { unit: "ms" });
const searchResultCount = ragMeter.createHistogram("rag.search.result_count", { unit: "{result}" });
const snapshotRefreshDuration = ragMeter.createHistogram("rag.snapshot_refresh.duration_ms", { unit: "ms" });
const snapshotSize = ragMeter.createHistogram("rag.snapshot.size_bytes", { unit: "By" });

export { normalizeWebsiteSourceUrl } from "./knowledgeUrl";

export function chunkText(text: string, options: { maxCharacters?: number; overlap?: number } = {}): string[] {
  const maxCharacters = options.maxCharacters ?? 1800;
  if (!Number.isInteger(maxCharacters) || maxCharacters < 2 || (options.overlap ?? 180) < 0) throw new Error("Invalid chunk size or overlap.");
  const overlap = Math.min(options.overlap ?? 180, Math.floor(maxCharacters / 2));
  const normalized = text.replace(/\r\n?/g, "\n").replace(/[\t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!normalized) {
    return [];
  }
  const chunks: string[] = [];
  // Keep Markdown sections separate, including headings in previously flattened imports.
  for (const section of normalized.split(/(?<=\s)(?=#{1,6} )/)) {
    const sectionText = section.trim();
    let start = 0;
    while (start < sectionText.length) {
      let end = Math.min(sectionText.length, start + maxCharacters);
      if (end < sectionText.length) {
        const boundary = sectionText.lastIndexOf("\n", end);
        const wordBoundary = sectionText.lastIndexOf(" ", end);
        if (boundary > start + maxCharacters / 2) end = boundary;
        else if (wordBoundary > start + maxCharacters / 2) end = wordBoundary;
      }
      const chunk = sectionText.slice(start, end).trim();
      if (chunk) {
        // A section can still carry more tokens than the embedding provider
        // accepts when a caller raises maxCharacters; split it instead of
        // sending one oversized input.
        chunks.push(...embeddingInputsForChunk(chunk));
      }
      if (end >= sectionText.length) {
        break;
      }
      start = Math.max(start + 1, end - overlap);
    }
  }
  return chunks;
}

export function hashContent(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The texts to embed for one stored chunk. A chunk written by an older
 * pipeline can exceed the provider's input limit, so it is split rather than
 * truncated or sent as one rejected input.
 */
export function embeddingInputsForChunk(content: string): string[] {
  return splitToTokenBudget(content).flatMap((piece) => splitToByteBudget(piece));
}

// The API reports a website's page limit, so its clients tell a sample from a full read by these.
export { ONBOARDING_CRAWL_PAGE_LIMIT };

/** The pages a full read of the business's website takes: what its plan's knowledge storage holds, up to the cap. */
export async function fullCrawlPageLimitFor(tx: DatabaseTransaction, businessId: string): Promise<number> {
  return fullCrawlPageLimit(getKnowledgeStorageLimitBytes(await resolveBusinessBillingPlan(tx, businessId)));
}

/** The limit a website's next read takes: a sample stays a sample, and any other read takes the plan's full limit. */
async function nextCrawlLimit(tx: DatabaseTransaction, businessId: string, sample: boolean): Promise<number> {
  return sample ? ONBOARDING_CRAWL_PAGE_LIMIT : await fullCrawlPageLimitFor(tx, businessId);
}

export async function createKnowledgeDocument(
  context: DomainContext,
  input: { userId: string; businessId: string; title: string; sourceType: string; sourceUrl?: string; onboarding?: boolean; agentId?: string | undefined },
): Promise<string> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (input.agentId) await requireActiveAgentInTransaction(tx, input.businessId, input.agentId);
    // finalizeUpload creates the document for an uploaded file.
    if (input.sourceType !== "website") throw Object.assign(new Error('sourceType must be "website". Upload files with /api/uploads.'), { status: 400 });
    return await createKnowledgeDocumentInTransaction(tx, input);
  });
}

/**
 * Adds a website as a knowledge source and queues its crawl. The caller checks
 * who may do that. On the business's website step, onboarding's website page
 * (onboarding) saves the URL as the business's website, and an API sample
 * read (sample) does when the business has none yet; any other source leaves
 * the business's website alone. onboarding or sample limit the crawl to a
 * sample of the site. Submitting a website that is already a
 * source returns that source. agentId makes the website that agent's alone;
 * a host that's already a source for another scope is refused with 409.
 */
export async function createKnowledgeDocumentInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; title: string; sourceUrl?: string | undefined; onboarding?: boolean | undefined; sample?: boolean | undefined; agentId?: string | undefined },
): Promise<string> {
  if (!input.sourceUrl) throw Object.assign(new Error("A website source URL is required."), { status: 400 });
  const sourceUrl = normalizeWebsiteSourceUrl(input.sourceUrl);
  const crawlLimit = await nextCrawlLimit(tx, input.businessId, Boolean(input.onboarding || input.sample));
  // Serialize website submissions so retries/revisited forms reuse the same import.
  const business = (await tx.select({ onboardingStage: businesses.onboardingStage, partnerId: businesses.partnerId, accessLevel: businesses.partnerAccessLevel, websiteUrl: businesses.websiteUrl }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1).for("update"))[0];
  const agentId = input.agentId ?? null;
  // Only onboarding sets the business's website, and only on its website
  // step: a request that says it's onboarding for a business past it, or a
  // second site added later, such as the business's docs, must not replace
  // it. An agent's own website isn't the business's website either.
  const onWebsiteStep = business?.onboardingStage === "website" || (Boolean(input.onboarding) && business?.onboardingStage === "language");
  if (!agentId && onWebsiteStep && (input.onboarding || (input.sample && !business?.websiteUrl))) {
    await tx.update(businesses).set({ websiteUrl: sourceUrl, updatedAt: new Date() }).where(eq(businesses.id, input.businessId));
    // Submitting a website answers the language question too: the import reads
    // it. The wait then opens on the step after the website.
    const from = business?.onboardingStage === "website" ? "website" : business?.onboardingStage === "language" ? "language" : null;
    if (from) {
      await moveOnboardingStageInTransaction(tx, { businessId: input.businessId, from, to: stageAfterWebsite(business), partnerId: business?.partnerId ?? null, accessLevel: business?.accessLevel });
    }
  }
  const existing = (await tx.select().from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceUrl, sourceUrl))).limit(1).for("update"))[0];
  await assertWebsiteScopeFree(tx, { businessId: input.businessId, sourceUrl, agentId, existing: existing ? { agentId: existing.agentId ?? null } : undefined });
  if (existing) {
    // A retry of an onboarding submission is still onboarding: without the
    // limit it would fall back to the full crawl this sampling exists to defer.
    // A crawl that stopped moving gets read again too, so resubmitting the site is a way out.
    if (["cancelled", "error"].includes(existing.status) || (existing.status === "processing" && await websiteCrawlStalled(tx, input.businessId, existing.id))) await queueKnowledgeDocumentRetry(tx, { businessId: input.businessId, documentId: existing.id, crawlLimit }, existing);
    return existing.id;
  }
  const [document] = await tx.insert(knowledgeDocuments).values({
    businessId: input.businessId,
    title: input.title.trim(),
    sourceType: "website",
    sourceUrl,
    status: "processing",
    agentId,
  }).returning({ id: knowledgeDocuments.id });
  if (!document) {
    throw new Error("Knowledge document could not be created.");
  }
  const [ingestion] = await tx.insert(websiteIngestionJobs).values({ businessId: input.businessId, rootDocumentId: document.id, websiteUrl: sourceUrl, provider: "firecrawl", status: "queued", pageLimit: crawlLimit }).returning({ id: websiteIngestionJobs.id });
  await enqueueOutbox(tx, {
    topic: "knowledge.crawlWebsite",
    businessId: input.businessId,
    aggregateType: "knowledge_document",
    aggregateId: document.id,
    dedupeKey: `knowledge:${document.id}:crawl`,
    payload: { url: sourceUrl, documentId: document.id, revision: 0, websiteIngestionJobId: ingestion!.id, limit: crawlLimit },
  });
  return document.id;
}

export const WEBSITE_IN_SHARED_KNOWLEDGE = "This website is already in your shared knowledge. Turn it off for the agents that shouldn't use it.";

/**
 * Refuses a website whose host is already a source in another scope: the
 * shared knowledge, or another agent's. One URL can be one row per business,
 * so the two can't each hold a copy. existing is the row with this exact URL,
 * when the caller already read it.
 */
export async function assertWebsiteScopeFree(tx: DatabaseTransaction, input: { businessId: string; sourceUrl: string; agentId: string | null; existing?: { agentId: string | null } | undefined }): Promise<void> {
  const host = websiteHost(input.sourceUrl);
  const other = input.existing
    ? input.existing
    : host === null ? undefined : (await tx.select({ sourceUrl: knowledgeDocuments.sourceUrl, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceType, "website"))))
      .find((row) => (row.agentId ?? null) !== input.agentId && websiteHost(row.sourceUrl) === host);
  const owner = other ? other.agentId ?? null : input.agentId;
  if (owner === input.agentId) return;
  if (!owner) throw Object.assign(new Error(WEBSITE_IN_SHARED_KNOWLEDGE), { status: 409, code: "knowledge_website_in_shared" });
  const [agent] = await tx.select({ name: agents.name }).from(agents).where(and(eq(agents.businessId, input.businessId), eq(agents.id, owner))).limit(1);
  throw Object.assign(new Error(`This website is already in ${agent?.name ?? "another agent"}'s knowledge.`), { status: 409, code: "knowledge_website_in_agent", agentId: owner, agentName: agent?.name ?? null });
}

export async function listKnowledgeSnippets(context: DomainContext, input: { userId: string; businessId: string }) {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    return await tx.select().from(knowledgeSnippets).where(eq(knowledgeSnippets.businessId, input.businessId)).orderBy(desc(knowledgeSnippets.priority), asc(knowledgeSnippets.title));
  });
}

async function queueKnowledgeDocumentRetry(tx: DatabaseTransaction, input: { businessId: string; documentId: string; crawlLimit?: number | undefined; refresh?: boolean | undefined }, document: Pick<typeof knowledgeDocuments.$inferSelect, "id" | "sourceType" | "sourceUrl" | "revision">): Promise<void> {
    await tx.update(knowledgeDocuments).set({ status: document.sourceType === "website" ? "processing" : "pending", processingProgress: 0, error: null, revision: sql`${knowledgeDocuments.revision} + 1`, updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId)));
    // A sample stays a sample. Any other limit, such as one an older plan or release set, becomes the plan's full read.
    // A weekly refresh reads at the source's own limit, cut to the plan's when the plan shrank: only an expand raises it.
    const retryLimit = document.sourceType !== "website" ? 0
      : input.refresh && input.crawlLimit !== undefined ? Math.min(input.crawlLimit, await fullCrawlPageLimitFor(tx, input.businessId))
        : await nextCrawlLimit(tx, input.businessId, input.crawlLimit !== undefined && input.crawlLimit <= ONBOARDING_CRAWL_PAGE_LIMIT);
    const ingestion = document.sourceType === "website" && document.sourceUrl ? (await tx.insert(websiteIngestionJobs).values({ businessId: input.businessId, rootDocumentId: input.documentId, websiteUrl: document.sourceUrl, provider: "firecrawl", status: "queued", pageLimit: retryLimit }).onConflictDoUpdate({ target: websiteIngestionJobs.rootDocumentId, set: { status: "queued", importedCount: 0, indexedCount: 0, expectedCount: null, errorCount: 0, lastError: null, pageLimit: retryLimit, updatedAt: new Date() } }).returning({ id: websiteIngestionJobs.id }))[0] : undefined;
    await enqueueOutbox(tx, { topic: document.sourceType === "website" ? "knowledge.crawlWebsite" : "knowledge.extractDocument", businessId: input.businessId, aggregateType: "knowledge_document", aggregateId: input.documentId, dedupeKey: `knowledge:${input.documentId}:retry:${document.revision + 1}`, payload: document.sourceType === "website" && document.sourceUrl ? { documentId: input.documentId, url: document.sourceUrl, revision: document.revision + 1, websiteIngestionJobId: ingestion!.id, limit: retryLimit, ...(input.refresh ? { refresh: true } : {}) } : { documentId: input.documentId, revision: document.revision + 1 } });
}

/** Reads a source again. A website keeps the page limit its last crawl ran with, so retrying onboarding's sample reads a sample again. */
export async function retryKnowledgeDocument(context: DomainContext, input: { userId: string; businessId: string; documentId: string }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    const [crawl] = await tx.select({ pageLimit: websiteIngestionJobs.pageLimit }).from(websiteIngestionJobs).where(and(eq(websiteIngestionJobs.businessId, input.businessId), eq(websiteIngestionJobs.rootDocumentId, input.documentId))).limit(1);
    if (!(await retryKnowledgeDocumentInTransaction(tx, { ...input, crawlLimit: crawl?.pageLimit ?? undefined }))) throw Object.assign(new Error("Knowledge document not found."), { status: 404 });
  });
}

/** Whether the document's crawl should be running but stopped moving. */
async function websiteCrawlStalled(tx: DatabaseTransaction, businessId: string, documentId: string): Promise<boolean> {
  const [crawl] = await tx.select({ status: websiteIngestionJobs.status, updatedAt: websiteIngestionJobs.updatedAt, dispatch: sql<WebsiteImportDispatch | null>`${websiteImportDispatchSql("website_ingestion_jobs")}` }).from(websiteIngestionJobs).where(and(eq(websiteIngestionJobs.businessId, businessId), eq(websiteIngestionJobs.rootDocumentId, documentId))).limit(1);
  return Boolean(crawl && isWebsiteImportStalled(crawl));
}

/**
 * Queues a source's crawl or extraction again: a sample when crawlLimit is a
 * sample's, the plan's full read otherwise. refresh marks the weekly read,
 * which leaves the bell alone. False when the business has no such document.
 */
export async function retryKnowledgeDocumentInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string; crawlLimit?: number | undefined; refresh?: boolean | undefined }): Promise<boolean> {
  const document = (await tx.select({ id: knowledgeDocuments.id, sourceType: knowledgeDocuments.sourceType, sourceUrl: knowledgeDocuments.sourceUrl, revision: knowledgeDocuments.revision }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1).for("update"))[0];
  if (!document) return false;
  await queueKnowledgeDocumentRetry(tx, input, document);
  return true;
}

/**
 * Reads the rest of a site that onboarding only sampled. Re-crawling at the
 * full limit replaces the partial import rather than adding a second copy.
 */
export async function expandWebsiteCrawl(context: DomainContext, input: { userId: string; businessId: string; documentId: string }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    await expandWebsiteCrawlInTransaction(tx, input);
  });
}

export async function expandWebsiteCrawlInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string }): Promise<void> {
  const document = (await tx.select({ id: knowledgeDocuments.id, sourceType: knowledgeDocuments.sourceType, sourceUrl: knowledgeDocuments.sourceUrl, revision: knowledgeDocuments.revision }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1).for("update"))[0];
  if (!document) throw Object.assign(new Error("Knowledge document not found."), { status: 404 });
  if (document.sourceType !== "website" || !document.sourceUrl) throw Object.assign(new Error("Only a website import can be read further."), { status: 400 });
  await queueKnowledgeDocumentRetry(tx, input, document);
}

export async function setKnowledgeDocumentActive(context: DomainContext, input: { userId: string; businessId: string; documentId: string; active: boolean }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async tx => {
    await requireBusinessAdmin(tx, input);
    if (!await setKnowledgeDocumentActiveInTransaction(tx, input)) throw Object.assign(new Error("Knowledge document not found."), { status: 404 });
  });
}

/** Turns a document on or off for the agent. False when the business has no such document. Callers authorize first. */
export async function setKnowledgeDocumentActiveInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string; active: boolean }): Promise<boolean> {
  const [document] = await tx.update(knowledgeDocuments).set({ active: input.active, updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).returning({ id: knowledgeDocuments.id });
  if (!document) return false;
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_document", aggregateId: input.documentId, dedupeKey: `knowledge:${input.documentId}:active:${Date.now()}`, payload: { businessId: input.businessId, reason: "document_activity_changed" } });
  await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "document_activity_changed" });
  return true;
}

export async function cancelKnowledgeDocument(context: DomainContext, input: { userId: string; businessId: string; documentId: string }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    await cancelKnowledgeDocumentInTransaction(tx, input);
  });
}

export async function cancelKnowledgeDocumentInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string }): Promise<void> {
  const [document] = await tx.update(knowledgeDocuments).set({ status: "cancelled", revision: sql`${knowledgeDocuments.revision} + 1`, error: "Cancelled by operator.", updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.status, "processing"))).returning({ id: knowledgeDocuments.id });
  if (!document) throw Object.assign(new Error("Only a processing knowledge document can be cancelled."), { status: 409 });
  await tx.update(websiteIngestionJobs).set({ status: "cancelled", updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.businessId, input.businessId), eq(websiteIngestionJobs.rootDocumentId, input.documentId)));
}

export async function getKnowledgeDocumentContent(context: DomainContext, input: { userId: string; businessId: string; documentId: string }): Promise<{ document: Record<string, unknown>; content: string } | null> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessMembership(tx, input);
    const document = (await tx.select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title, sourceType: knowledgeDocuments.sourceType, sourceUrl: knowledgeDocuments.sourceUrl, status: knowledgeDocuments.status, mimeType: knowledgeDocuments.mimeType, fileName: storageObjects.fileName, contentLength: storageObjects.contentLength, updatedAt: knowledgeDocuments.updatedAt }).from(knowledgeDocuments).leftJoin(storageObjects, eq(knowledgeDocuments.storageObjectId, storageObjects.id)).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1))[0];
    if (!document) return null;
    const chunks = await tx.select({ content: knowledgeChunks.content }).from(knowledgeChunks).where(and(eq(knowledgeChunks.documentId, input.documentId), eq(knowledgeChunks.businessId, input.businessId))).orderBy(asc(knowledgeChunks.sequence));
    return { document, content: chunks.map((chunk) => chunk.content.trim()).filter(Boolean).join("\n\n") };
  });
}

export async function deleteKnowledgeDocument(context: DomainContext, input: { userId: string; businessId: string; documentId: string }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (!await deleteKnowledgeDocumentInTransaction(tx, input)) throw Object.assign(new Error("Knowledge document not found."), { status: 404 });
  });
}

/** Deletes a document and its indexed text. False when the business has no such document. Callers authorize first. */
export async function deleteKnowledgeDocumentInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string }): Promise<boolean> {
  await tx.delete(knowledgeChunks).where(and(eq(knowledgeChunks.documentId, input.documentId), eq(knowledgeChunks.businessId, input.businessId)));
  const [document] = await tx.delete(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).returning({ id: knowledgeDocuments.id, storageObjectId: knowledgeDocuments.storageObjectId, sourceType: knowledgeDocuments.sourceType, sourceUrl: knowledgeDocuments.sourceUrl, websiteDocumentId: knowledgeDocuments.websiteDocumentId, agentId: knowledgeDocuments.agentId });
  if (document) await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, keys: [websiteImportFailedKey(document.id)] });
  if (!document) return false;
  if (document.sourceType === "website") await excludeDeletedWebsitePageInTransaction(tx, { businessId: input.businessId, page: document });
  // Downloads stop now; the retained-object sweep deletes the file within 15 minutes.
  if (document.storageObjectId) await tx.update(storageObjects).set({ retentionUntil: new Date(), updatedAt: new Date() }).where(and(eq(storageObjects.id, document.storageObjectId), eq(storageObjects.businessId, input.businessId)));
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_document", aggregateId: document.id, dedupeKey: `knowledge:${document.id}:deleted:${Date.now()}`, payload: { businessId: input.businessId, reason: "document_deleted" } });
  await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "document_deleted" });
  return true;
}

/**
 * Keeps a page someone deleted out of its website's later reads, so a re-read
 * or the weekly refresh doesn't bring it back. Its website is the import it
 * came from, or for an older page saved before pages were linked, the
 * imports of its host in its scope. Deleting a website's own address deletes
 * the website, which takes its list with it.
 */
async function excludeDeletedWebsitePageInTransaction(tx: DatabaseTransaction, input: { businessId: string; page: { id: string; sourceUrl: string | null; websiteDocumentId: string | null; agentId: string | null } }): Promise<void> {
  const { page } = input;
  if (!page.sourceUrl) return;
  let url: string;
  try {
    url = normalizeWebsiteSourceUrl(page.sourceUrl, { keepQuery: true });
  } catch {
    return;
  }
  const host = websiteHost(url);
  const roots = page.websiteDocumentId && page.websiteDocumentId !== page.id
    ? [page.websiteDocumentId]
    : (await tx.select({ id: knowledgeDocuments.id, sourceUrl: knowledgeDocuments.sourceUrl }).from(websiteIngestionJobs).innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, websiteIngestionJobs.rootDocumentId))
      .where(and(eq(websiteIngestionJobs.businessId, input.businessId), page.agentId ? eq(knowledgeDocuments.agentId, page.agentId) : isNull(knowledgeDocuments.agentId))))
      .filter((root) => root.id !== page.id && host !== null && websiteHost(root.sourceUrl) === host).map((root) => root.id);
  if (!roots.length) return;
  await tx.update(websiteIngestionJobs).set({ excludedPageUrls: sql`array_append(${websiteIngestionJobs.excludedPageUrls}, ${url}::text)`, updatedAt: new Date() })
    .where(and(eq(websiteIngestionJobs.businessId, input.businessId), inArray(websiteIngestionJobs.rootDocumentId, roots), sql`not (${url}::text = any(${websiteIngestionJobs.excludedPageUrls}))`));
}

/** The pages someone deleted from a website, which its reads skip. */
export async function websiteExcludedPageUrls(context: DomainContext, input: { businessId: string; documentId: string }): Promise<string[]> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [job] = await tx.select({ excluded: websiteIngestionJobs.excludedPageUrls }).from(websiteIngestionJobs).where(and(eq(websiteIngestionJobs.businessId, input.businessId), eq(websiteIngestionJobs.rootDocumentId, input.documentId))).limit(1);
    return job?.excluded ?? [];
  });
}

/** A website URL's host, lowercased and without www, which groups its pages. */
export function websiteHost(sourceUrl: string | null): string | null {
  if (!sourceUrl) return null;
  try {
    return new URL(sourceUrl).host.toLowerCase().replace(/^www\./u, "");
  } catch {
    return null;
  }
}

/** Deletes every imported page from the same website as the given page, and returns how many went. */
export async function deleteWebsiteKnowledge(context: DomainContext, input: { userId: string; businessId: string; documentId: string }): Promise<number> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    return await deleteWebsiteKnowledgeInTransaction(tx, input);
  });
}

/** Deletes a website's pages, those of the same host and the same agent or shared scope, and returns how many went. Callers authorize first. */
export async function deleteWebsiteKnowledgeInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string }): Promise<number> {
    const [page] = await tx.select({ sourceType: knowledgeDocuments.sourceType, sourceUrl: knowledgeDocuments.sourceUrl, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1);
    if (!page) throw Object.assign(new Error("Knowledge document not found."), { status: 404, code: "not_found" });
    const host = page.sourceType === "website" ? websiteHost(page.sourceUrl) : null;
    if (!host) throw Object.assign(new Error("Only imported website pages can be deleted by website."), { status: 400 });
    // A crawled page being saved finishes first, and later ones wait until this commits.
    await lockKnowledgeStorage(tx, input.businessId);
    const pages = await tx.select({ id: knowledgeDocuments.id, sourceUrl: knowledgeDocuments.sourceUrl, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceType, "website")));
    const ids = pages.filter((candidate) => candidate.agentId === page.agentId && websiteHost(candidate.sourceUrl) === host).map((candidate) => candidate.id);
    // A crawl of this website still running would bring the pages back. Cancelling its import, like
    // cancelKnowledgeDocument does, stops it at the next page; a deleted import stops it too.
    const crawls = (await tx.select({ id: websiteIngestionJobs.id, websiteUrl: websiteIngestionJobs.websiteUrl, rootDocumentId: websiteIngestionJobs.rootDocumentId }).from(websiteIngestionJobs)
      .where(and(eq(websiteIngestionJobs.businessId, input.businessId), notInArray(websiteIngestionJobs.status, ["completed", "failed", "cancelled"]))))
      .filter((crawl) => websiteHost(crawl.websiteUrl) === host || (crawl.rootDocumentId !== null && ids.includes(crawl.rootDocumentId)));
    if (crawls.length) {
      await tx.update(websiteIngestionJobs).set({ status: "cancelled", updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.businessId, input.businessId), inArray(websiteIngestionJobs.id, crawls.map((crawl) => crawl.id))));
      const imports = crawls.flatMap((crawl) => crawl.rootDocumentId && !ids.includes(crawl.rootDocumentId) ? [crawl.rootDocumentId] : []);
      if (imports.length) await tx.update(knowledgeDocuments).set({ status: "cancelled", revision: sql`${knowledgeDocuments.revision} + 1`, error: "Cancelled by operator.", updatedAt: new Date() }).where(and(eq(knowledgeDocuments.businessId, input.businessId), inArray(knowledgeDocuments.id, imports), eq(knowledgeDocuments.status, "processing")));
    }
    await tx.delete(knowledgeChunks).where(and(eq(knowledgeChunks.businessId, input.businessId), inArray(knowledgeChunks.documentId, ids)));
    await tx.delete(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), inArray(knowledgeDocuments.id, ids)));
    if (ids.length) await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, keys: ids.map(websiteImportFailedKey) });
    await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_document", aggregateId: input.documentId, dedupeKey: `knowledge:website:${input.documentId}:deleted:${Date.now()}`, payload: { businessId: input.businessId, reason: "document_deleted" } });
    await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "document_deleted" });
    return ids.length;
}

export async function createKnowledgeSnippet(
  context: DomainContext,
  input: { userId: string; businessId: string; title: string; content: string; tags?: string[]; priority?: number; active?: boolean; agentId?: string | undefined },
): Promise<string> {
  return await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (input.agentId) await requireActiveAgentInTransaction(tx, input.businessId, input.agentId);
    return (await createKnowledgeSnippetInTransaction(tx, input)).id;
  });
}

/** Inserts a snippet, shared unless agentId names the one agent that uses it, and refreshes the agent snapshot. Callers authorize first. */
export async function createKnowledgeSnippetInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; title: string; content: string; tags?: string[]; priority?: number; active?: boolean; agentId?: string | undefined },
): Promise<typeof knowledgeSnippets.$inferSelect> {
  const [snippet] = await tx.insert(knowledgeSnippets).values({ businessId: input.businessId, title: input.title.trim(), content: input.content.trim(), tags: input.tags ?? [], priority: input.priority ?? 0, active: input.active ?? true, agentId: input.agentId ?? null }).returning();
  if (!snippet) throw new Error("Knowledge snippet could not be created.");
  await enqueueKnowledgeEntryEmbedding(tx, input.businessId, snippet.id);
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_snippet", aggregateId: snippet.id, dedupeKey: `knowledge-snippet:${snippet.id}:snapshot:${Date.now()}`, payload: { businessId: input.businessId, reason: "snippet_created" } });
  await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "snippet_created" });
  return snippet;
}

/**
 * Asks the worker to embed the business's entries that need it, so search
 * finds a new or edited entry by its meaning within a minute. The worker's
 * periodic check catches any it misses.
 */
async function enqueueKnowledgeEntryEmbedding(tx: DatabaseTransaction, businessId: string, snippetId: string): Promise<void> {
  await enqueueOutbox(tx, { topic: "knowledge.reembedBusiness", businessId, aggregateType: "knowledge_snippet", aggregateId: snippetId, dedupeKey: `knowledge-snippet:${snippetId}:embed:${Date.now()}`, payload: {} });
}

export async function updateKnowledgeSnippet(
  context: DomainContext,
  input: { userId: string; businessId: string; snippetId: string; title?: string; content?: string; tags?: string[]; priority?: number; active?: boolean },
): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (!await updateKnowledgeSnippetInTransaction(tx, input)) throw Object.assign(new Error("Knowledge snippet not found."), { status: 404 });
  });
}

/** Changes the fields given and refreshes the agent snapshot. Null when the business has no such snippet. Callers authorize first. */
export async function updateKnowledgeSnippetInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; snippetId: string; title?: string | undefined; content?: string | undefined; tags?: string[] | undefined; priority?: number | undefined; active?: boolean | undefined },
): Promise<typeof knowledgeSnippets.$inferSelect | null> {
  const [snippet] = await tx.update(knowledgeSnippets).set({ ...(input.title !== undefined ? { title: input.title.trim() } : {}), ...(input.content !== undefined ? { content: input.content.trim() } : {}), tags: input.tags, priority: input.priority, active: input.active, updatedAt: new Date() }).where(and(eq(knowledgeSnippets.id, input.snippetId), eq(knowledgeSnippets.businessId, input.businessId))).returning();
  if (!snippet) return null;
  if (input.title !== undefined || input.content !== undefined) await enqueueKnowledgeEntryEmbedding(tx, input.businessId, snippet.id);
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_snippet", aggregateId: snippet.id, dedupeKey: `knowledge-snippet:${snippet.id}:snapshot:${Date.now()}`, payload: { businessId: input.businessId, reason: "snippet_updated" } });
  await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "snippet_updated" });
  return snippet;
}

export async function deleteKnowledgeSnippet(context: DomainContext, input: { userId: string; businessId: string; snippetId: string }): Promise<void> {
  await withBusinessTransaction(context.db, { ...input, actorType: "operator" }, async (tx) => {
    await requireBusinessAdmin(tx, input);
    if (!await deleteKnowledgeSnippetInTransaction(tx, input)) throw Object.assign(new Error("Knowledge snippet not found."), { status: 404 });
  });
}

/** Deletes a snippet and refreshes the agent snapshot. False when the business has no such snippet. Callers authorize first. */
export async function deleteKnowledgeSnippetInTransaction(tx: DatabaseTransaction, input: { businessId: string; snippetId: string }): Promise<boolean> {
  const [snippet] = await tx.delete(knowledgeSnippets).where(and(eq(knowledgeSnippets.id, input.snippetId), eq(knowledgeSnippets.businessId, input.businessId))).returning({ id: knowledgeSnippets.id });
  if (!snippet) return false;
  await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_snippet", aggregateId: snippet.id, dedupeKey: `knowledge-snippet:${snippet.id}:snapshot:${Date.now()}`, payload: { businessId: input.businessId, reason: "snippet_deleted" } });
  await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "snippet_deleted" });
  return true;
}

type IndexDocumentInput = { businessId: string; documentId: string; text: string; embeddings: number[][]; embeddingFingerprint?: string };

type IndexDocumentResult = { chunkCount: number; indexed: boolean; documentId: string };

async function recordKnowledgeDocumentIndexed(context: DomainContext, input: { businessId: string; documentId: string }): Promise<void> {
  await recordProductEventBestEffort(context, {
    name: "knowledge.document_indexed",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: { documentId: input.documentId },
  });
}

/**
 * Makes indexing jobs for one business take turns, so each one's plan-limit
 * check sees the others' text. Take it before any document lock, in the order
 * createKnowledgeDocument and finalizeUpload use. NO KEY UPDATE leaves inserts
 * that reference the business, like transcripts, free to run.
 */
async function lockKnowledgeStorage(tx: DatabaseTransaction, businessId: string): Promise<void> {
  await tx.select({ id: businesses.id }).from(businesses).where(eq(businesses.id, businessId)).for("no key update");
}

async function knowledgeStorageLimitError(tx: DatabaseTransaction, input: { businessId: string; documentId: string; chunks: string[] }): Promise<string | undefined> {
  const limit = getKnowledgeStorageLimitBytes(await resolveBusinessBillingPlan(tx, input.businessId));
  if (limit === null) return undefined;
  const newBytes = input.chunks.reduce((total, chunk) => total + Buffer.byteLength(chunk, "utf8"), 0);
  return await getKnowledgeStorageUsageBytes(tx, input.businessId, { excludeDocumentId: input.documentId }) + newBytes > limit ? knowledgeStorageLimitMessage(limit) : undefined;
}

/**
 * The plan-limit message when a document's text can't fit, so the worker can
 * fail it before paying to embed it. Indexing checks again under the lock.
 */
export async function checkKnowledgeStorageLimit(context: DomainContext, input: { businessId: string; documentId: string; text: string }): Promise<string | undefined> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, (tx) => knowledgeStorageLimitError(tx, { ...input, chunks: chunkText(input.text) }));
}

export async function indexDocumentText(context: DomainContext, input: IndexDocumentInput): Promise<{ chunkCount: number }> {
  const result = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await lockKnowledgeStorage(tx, input.businessId);
    return await indexDocumentTextInTransaction(tx, input);
  });
  if (result.indexed) await recordKnowledgeDocumentIndexed(context, { businessId: input.businessId, documentId: result.documentId });
  return { chunkCount: result.chunkCount };
}

/** Rebuild stored evidence without fetching the source or overwriting a concurrent edit. */
async function indexDocumentTextInTransaction(tx: DatabaseTransaction, input: IndexDocumentInput, preserveImport = false): Promise<IndexDocumentResult> {
    const document = (await tx.select().from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1).for("update"))[0];
    if (!document) {
      throw new Error("Knowledge document not found.");
    }
    if (document.status === "cancelled") return { chunkCount: 0, indexed: false, documentId: input.documentId };
    const chunks = chunkText(input.text);
    if (chunks.length === 0) {
      await markKnowledgeDocumentFailedInTransaction(tx, input, document.revision, "No readable text was extracted from the document.");
      throw new Error("No readable text was extracted from the document.");
    }
    if (input.embeddings.length !== chunks.length || input.embeddings.some((embedding) => embedding.length === 0)) {
      await markKnowledgeDocumentFailedInTransaction(tx, input, document.revision, "Knowledge embeddings are unavailable or incomplete.");
      throw new Error("Knowledge embeddings are unavailable or incomplete.");
    }
    const limitError = await knowledgeStorageLimitError(tx, { ...input, chunks });
    if (limitError) {
      // Retrying can't fit the text, so fail the document instead of throwing.
      await markKnowledgeDocumentFailedInTransaction(tx, input, document.revision, limitError);
      return { chunkCount: 0, indexed: false, documentId: input.documentId };
    }
    await tx.delete(knowledgeChunks).where(and(eq(knowledgeChunks.documentId, input.documentId), eq(knowledgeChunks.businessId, input.businessId)));
    const rows = chunks.map((content, sequence) => ({
      businessId: input.businessId,
      documentId: input.documentId,
      sequence,
      content,
      contentHash: hashContent(content),
      embedding: input.embeddings[sequence]!,
      ...(input.embeddingFingerprint ? { embeddingFingerprint: input.embeddingFingerprint } : {}),
      embeddingStatus: input.embeddingFingerprint ? "completed" : "pending",
      embeddingError: null,
    }));
    // A statement can bind at most 65,535 values, and each row binds 9.
    for (let start = 0; start < rows.length; start += 1000) {
      await tx.insert(knowledgeChunks).values(rows.slice(start, start + 1000));
    }
    await tx.update(knowledgeDocuments).set({ status: preserveImport ? "processing" : "indexed", processingProgress: 100, contentHash: hashContent(input.text), revision: document.revision + (preserveImport ? 0 : 1), updatedAt: new Date() }).where(eq(knowledgeDocuments.id, input.documentId));
    if (!preserveImport) await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: input.businessId, aggregateType: "knowledge_document", aggregateId: input.documentId, dedupeKey: `knowledge:${input.documentId}:snapshot:${document.revision + 1}`, payload: { businessId: input.businessId, reason: "document_indexed" } });
    if (!preserveImport) await enqueueKnowledgeDerivedRefresh(tx, { businessId: input.businessId, reason: "document_indexed" });
    await enqueueOutbox(tx, {
      topic: "realtime.publish",
      businessId: input.businessId,
      aggregateType: "knowledge_document",
      aggregateId: input.documentId,
      dedupeKey: `knowledge:${input.documentId}:progress:${document.revision + 1}`,
      payload: { type: "document.progressed", entityId: input.documentId, progress: 100 },
    });
    return { chunkCount: chunks.length, indexed: !preserveImport, documentId: input.documentId };
}

/** Commit a crawled page only while its originating import is still current. */
export async function indexCrawledWebsitePage(context: DomainContext, input: IndexDocumentInput & { sourceRevision: number; sourceUrl: string; title: string }): Promise<{ chunkCount: number }> {
  const result = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx): Promise<IndexDocumentResult> => {
    await lockKnowledgeStorage(tx, input.businessId);
    const [source] = await tx.select().from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1).for("update");
    if (!source || source.status !== "processing" || source.revision !== input.sourceRevision) return { chunkCount: 0, indexed: false, documentId: input.documentId };
    const sourceUrl = normalizeWebsiteSourceUrl(input.sourceUrl, { keepQuery: true });
    // A page belongs to the website its crawl started from, and to that website's agent.
    const websiteDocumentId = source.websiteDocumentId ?? source.id;
    const [existingPage] = await tx.select({ id: knowledgeDocuments.id, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, input.businessId), eq(knowledgeDocuments.sourceUrl, sourceUrl))).limit(1);
    // A page another scope already holds stays theirs.
    if (existingPage && existingPage.agentId !== source.agentId) return { chunkCount: 0, indexed: false, documentId: input.documentId };
    const [page] = await tx.insert(knowledgeDocuments).values({ businessId: input.businessId, sourceType: "website", title: input.title, sourceUrl, status: "processing", agentId: source.agentId, websiteDocumentId }).onConflictDoUpdate({ target: [knowledgeDocuments.businessId, knowledgeDocuments.sourceUrl], set: { title: input.title, status: "processing", error: null, updatedAt: new Date() } }).returning({ id: knowledgeDocuments.id, websiteDocumentId: knowledgeDocuments.websiteDocumentId });
    if (!page) throw new Error("Website page could not be saved.");
    // A page saved before its website was linked joins it now.
    if (page.id !== source.id && page.id !== websiteDocumentId && !page.websiteDocumentId) await tx.update(knowledgeDocuments).set({ websiteDocumentId }).where(and(eq(knowledgeDocuments.id, page.id), eq(knowledgeDocuments.businessId, input.businessId)));
    return await indexDocumentTextInTransaction(tx, { ...input, documentId: page.id }, page.id === source.id);
  });
  if (result.indexed) await recordKnowledgeDocumentIndexed(context, { businessId: input.businessId, documentId: result.documentId });
  return { chunkCount: result.chunkCount };
}

async function markKnowledgeDocumentFailedInTransaction(
  tx: DatabaseTransaction,
  input: { businessId: string; documentId: string },
  revision: number,
  error: string,
): Promise<void> {
  await tx.update(knowledgeDocuments).set({ status: "error", processingProgress: 0, error, revision: revision + 1, updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId)));
  await tx.update(websiteIngestionJobs).set({ status: "failed", errorCount: 1, lastError: error, updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.rootDocumentId, input.documentId), eq(websiteIngestionJobs.businessId, input.businessId)));
  await enqueueOutbox(tx, {
    topic: "realtime.publish",
    businessId: input.businessId,
    aggregateType: "knowledge_document",
    aggregateId: input.documentId,
    dedupeKey: `knowledge:${input.documentId}:error:${revision + 1}`,
    payload: { type: "document.progressed", entityId: input.documentId, progress: 0, status: "error", error },
  });
}

export async function markKnowledgeDocumentFailed(
  context: DomainContext,
  input: { businessId: string; documentId: string; error?: string; expectedRevision?: number; websiteImport?: { url: string } },
): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const document = (await tx.select({ revision: knowledgeDocuments.revision, status: knowledgeDocuments.status, agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1).for("update"))[0];
    if (!document || document.status === "cancelled" || (input.expectedRevision !== undefined && document.revision !== input.expectedRevision)) return false;
    await markKnowledgeDocumentFailedInTransaction(tx, input, document.revision, input.error ?? "Knowledge indexing failed.");
    // A website import the crawl gave up on: the bell keeps it until an import of the site works or the document goes.
    if (input.websiteImport) await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "website_import_failed", key: websiteImportFailedKey(input.documentId), params: { site: websiteImportSite(input.websiteImport.url) }, href: websiteImportHref(document.agentId) });
    return true;
  });
}

export async function upsertWebsiteDocument(
  context: DomainContext,
  input: { businessId: string; sourceUrl: string; title: string },
): Promise<string> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [document] = await tx.insert(knowledgeDocuments).values({
      businessId: input.businessId,
      sourceType: "website",
      title: input.title.trim() || input.sourceUrl,
      sourceUrl: input.sourceUrl,
      status: "processing",
      processingProgress: 0,
      error: null,
    }).onConflictDoUpdate({
      target: [knowledgeDocuments.businessId, knowledgeDocuments.sourceUrl],
      set: { title: input.title.trim() || input.sourceUrl, status: "processing", processingProgress: 0, error: null, updatedAt: new Date() },
    }).returning({ id: knowledgeDocuments.id });
    if (!document) throw new Error("Website knowledge document could not be created.");
    return document.id;
  });
}

export async function searchKnowledge(
  context: DomainContext,
  input: { userId?: string; businessId: string; query: string; limit?: number; agentId?: string | null },
): Promise<Array<{ chunkId: string; title: string; content: string }>> {
  return (await searchKnowledgeEvidence(context, input)).matches;
}

// Each retrieval list's length. Weighing page kinds and dropping language copies needs more candidates than the 6 kept.
const SEARCH_CANDIDATES = 24;

// A chunk's first line: the heading of the section it opens, since chunkText
// starts a chunk at each Markdown heading. Each retrieval list ranks
// KNOWLEDGE_PASSAGES_PER_SECTION chunks that open with the same line in their
// place and moves the rest after every other chunk, so a section that many
// pages repeat, such as a price FAQ on every industry page, can't fill the
// list and keep other pages out of the candidates. The moved chunks stay in
// the list, so they still fill the results when little else matched, as when
// several uploaded files open with the same heading. The first 200
// characters, compared bytewise, keep the key cheap for a chunk without a line
// break, and only each side's best SECTION_SCAN chunks are grouped.
const sectionKey = sql`lower(left(split_part(content, chr(10), 1), 200)) COLLATE "C"`;
const sectionRepeatLast = sql`repeat > ${sql.raw(String(KNOWLEDGE_PASSAGES_PER_SECTION))}`;
const SECTION_SCAN = sql.raw("400");
const candidateColumns = sql`"chunkId", "documentId", title, content, "sourceUrl", "sourceRevision", sequence`;

type SearchScope = { businessId: string; agentId?: string | null };

const passageFields = sql`c.id AS "chunkId", c.document_id AS "documentId", d.title, c.content,
    d.source_url AS "sourceUrl", d.revision AS "sourceRevision", c.sequence`;
const passageFrom = sql`FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id`;

/** The indexed chunks a search reads: the agent's own sources and the shared ones still on for it. Without an agent, the default agent's. */
function passageFilters(scope: SearchScope) {
  return sql`c.business_id = ${scope.businessId} AND d.business_id = ${scope.businessId}
    AND d.status = 'indexed' AND ${documentInScope("d", scope.businessId, knowledgeScopeFor(scope.agentId))}`;
}

/**
 * The keyword side of a search, or null for a query without terms. A chunk
 * scores the weight of each query term it holds, its words and its page's
 * title together, and ts_rank_cd breaks ties. A term weighs by how few of the
 * scope's chunks hold it (BM25's inverse document frequency), counted in the
 * same pass: the business's own name, or "receptionist" on a receptionist
 * company's site, sits in nearly every chunk and weighs almost nothing, while
 * "SIP" or a product code decides. A chunk's words come from search_vector
 * (migration 0227), parsed once when the chunk was written; parsing every
 * chunk's text on each query ran past the statement timeout at a few thousand
 * chunks. A chunk written before 0227 and not yet filled parses its text here.
 * A section many pages repeat ranks its further chunks last.
 */
export function keywordSearchStatement(scope: SearchScope, terms: string[]) {
  if (!terms.length) return null;
  const { any, each } = knowledgeLexicalQueries(terms);
  const chunkWords = sql`coalesce(c.search_vector, to_tsvector('simple', c.content))`;
  const columns = each.map((query, index) => ({ query, column: sql.raw(`t${index}`) }));
  // Each page's title is parsed once, and only ids and numbers stay in the scan's rows; the best SECTION_SCAN read their text after.
  const matches = (query: string) => sql`(c.words @@ to_tsquery('simple', ${query}) OR t.words @@ to_tsquery('simple', ${query}))`;
  return sql`WITH titles AS MATERIALIZED (
      SELECT d.id, to_tsvector('simple', d.title) AS words FROM knowledge_documents d WHERE d.business_id = ${scope.businessId}
    ),
    hits AS MATERIALIZED (
      SELECT c.id, ts_rank_cd(c.words, to_tsquery('simple', ${any}), 32) AS rank_any,
        ${sql.join(columns.map(({ query, column }) => sql`${matches(query)}::int AS ${column}`), sql`, `)}
      FROM (SELECT c.id, c.document_id, ${chunkWords} AS words ${passageFrom} WHERE ${passageFilters(scope)}) c JOIN titles t ON t.id = c.document_id
      WHERE ${matches(any)}
    ),
    total AS MATERIALIZED (SELECT count(*)::float8 AS chunks ${passageFrom} WHERE ${passageFilters(scope)}),
    weights AS MATERIALIZED (
      SELECT ${sql.join(columns.map(({ column }) => sql`ln(1 + (total.chunks - frequency.${column} + 0.5) / (frequency.${column} + 0.5)) AS ${column}`), sql`, `)}
      FROM total, (SELECT ${sql.join(columns.map(({ column }) => sql`sum(${column})::float8 AS ${column}`), sql`, `)} FROM hits) frequency
    ),
    best AS MATERIALIZED (
      SELECT hits.id, hits.rank_any, ${sql.join(columns.map(({ column }) => sql`hits.${column} * weights.${column}`), sql` + `)} AS score
      FROM hits, weights ORDER BY score DESC, rank_any DESC, hits.id LIMIT ${SECTION_SCAN}
    )
    SELECT ${candidateColumns} FROM (
      SELECT *, row_number() OVER (PARTITION BY ${sectionKey} ORDER BY score DESC, rank_any DESC, "chunkId") AS repeat FROM (
        SELECT ${passageFields}, best.score, best.rank_any FROM best JOIN knowledge_chunks c ON c.id = best.id JOIN knowledge_documents d ON d.id = c.document_id
        WHERE c.business_id = ${scope.businessId} AND d.business_id = ${scope.businessId}
      ) scored
    ) ranked
    ORDER BY ${sectionRepeatLast}, score DESC, rank_any DESC, "chunkId"
    LIMIT ${sql.raw(String(SEARCH_CANDIDATES))}`;
}

/**
 * The embedding side of a search: the chunks nearest the query's embedding,
 * among those embedded in the same space. It compares every such chunk of the
 * scope exactly. An approximate index across all businesses can drop a small
 * business's chunks once filters apply, and a business's chunks are few enough
 * to compare in tens of milliseconds. The distance is taken inside the CTE so
 * it holds a number per chunk rather than the vector. A section many pages
 * repeat ranks its further chunks last.
 */
export function semanticSearchStatement(scope: SearchScope, embedding: number[], fingerprint?: string) {
  return sql`WITH eligible AS MATERIALIZED (SELECT ${passageFields}, c.embedding <=> ${JSON.stringify(embedding)}::vector AS distance ${passageFrom}
    WHERE ${passageFilters(scope)} AND c.embedding IS NOT NULL AND c.embedding_status = 'completed'
    ${fingerprint ? sql`AND c.embedding_fingerprint = ${fingerprint}` : sql``})
    SELECT ${candidateColumns} FROM (
      SELECT *, row_number() OVER (PARTITION BY ${sectionKey} ORDER BY distance, "chunkId") AS repeat FROM (
        SELECT * FROM eligible ORDER BY distance, "chunkId" LIMIT ${SECTION_SCAN}
      ) nearest
    ) ranked
    ORDER BY ${sectionRepeatLast}, distance, "chunkId" LIMIT ${sql.raw(String(SEARCH_CANDIDATES))}`;
}

/**
 * Multi-phrasing semantic search: scans the business's eligible knowledge
 * chunks once and computes cosine distances against every phrasing embedding
 * in a single statement, returning the same per-phrasing ranked candidates as
 * running semanticSearchStatement per phrasing.
 */
export function semanticMultiSearchStatement(scope: SearchScope, embeddings: readonly number[][], fingerprint?: string) {
  const vectors = sql.join(embeddings.map(embedding => sql`${JSON.stringify(embedding)}`), sql`, `);
  return sql`WITH queries(phrasing_idx, vec) AS (
      SELECT ordinality::int - 1, v::vector
      FROM unnest(ARRAY[${vectors}]::text[]) WITH ORDINALITY AS t(v, ordinality)
    ),
    base AS MATERIALIZED (
      SELECT ${passageFields}, c.embedding
      ${passageFrom}
      WHERE ${passageFilters(scope)} AND c.embedding IS NOT NULL AND c.embedding_status = 'completed'
      ${fingerprint ? sql`AND c.embedding_fingerprint = ${fingerprint}` : sql``}
    ),
    scored AS (
      SELECT q.phrasing_idx, b."chunkId", b."documentId", b.title, b.content, b."sourceUrl", b."sourceRevision", b.sequence,
        b.embedding <=> q.vec AS distance
      FROM base b CROSS JOIN queries q
    ),
    nearest AS (
      SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY phrasing_idx ORDER BY distance, "chunkId") AS pos
        FROM scored
      ) s WHERE pos <= ${SECTION_SCAN}
    ),
    ranked AS (
      SELECT *, row_number() OVER (PARTITION BY phrasing_idx, ${sectionKey} ORDER BY distance, "chunkId") AS repeat
      FROM nearest
    ),
    limited AS (
      SELECT *, row_number() OVER (PARTITION BY phrasing_idx ORDER BY ${sectionRepeatLast}, distance, "chunkId") AS final_rank
      FROM ranked
    )
    SELECT phrasing_idx AS "phrasingIndex", ${candidateColumns}
    FROM limited
    WHERE final_rank <= ${sql.raw(String(SEARCH_CANDIDATES))}
    ORDER BY phrasing_idx, final_rank`;
}

// A page whose path has a segment that can name a pricing page. It reads
// more pages than websitePageKind classes as pricing, such as /blog/pricing,
// so search rechecks each passage it returns.
const pricingPathPattern = `/(${websitePricingSegments.join("|")})(\\.(html?|php|aspx?))?([/?#]|$)`;
const PRICING_PASSAGES_PER_PAGE = 2;

/**
 * The pricing pages' side of a price question's search: each pricing page's
 * passages nearest the query's embedding, or its first passages without one,
 * at most PRICING_PASSAGES_PER_PAGE a page. Between passages as near, the
 * shortest address comes first, usually the site's default language. A
 * question in another language than the site, such as "combien coûte un
 * appel" on an English site, can leave the pricing page out of both other
 * sides.
 */
export function pricingPageSearchStatement(scope: SearchScope, embedding: number[] | null, fingerprint?: string) {
  const position = embedding ? sql`c.embedding <=> ${JSON.stringify(embedding)}::vector` : sql`c.sequence`;
  const embedded = embedding ? sql`AND c.embedding IS NOT NULL AND c.embedding_status = 'completed' ${fingerprint ? sql`AND c.embedding_fingerprint = ${fingerprint}` : sql``}` : sql``;
  return sql`WITH eligible AS MATERIALIZED (SELECT ${passageFields}, ${position} AS position ${passageFrom}
    WHERE ${passageFilters(scope)} AND d.source_url ~* ${pricingPathPattern} ${embedded})
    SELECT ${candidateColumns} FROM (
      SELECT *, row_number() OVER (PARTITION BY "documentId" ORDER BY position, "chunkId") AS place FROM eligible
    ) ranked WHERE place <= ${sql.raw(String(PRICING_PASSAGES_PER_PAGE))}
    ORDER BY place, position, length("sourceUrl"), "chunkId" LIMIT ${sql.raw(String(SEARCH_CANDIDATES))}`;
}

// Entries a search compares by meaning, and the most it returns.
const ENTRY_CANDIDATES = 6;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The entries nearest the query's embedding, among the ones given: those the
 * answering agent's snapshot holds, so search reads no entry the agent
 * doesn't know. Null without an id to compare.
 */
export function entrySemanticSearchStatement(businessId: string, entryIds: readonly string[], embedding: number[], fingerprint?: string) {
  const ids = entryIds.filter((id) => UUID.test(id));
  if (!ids.length) return null;
  return sql`SELECT s.id, s.embedding <=> ${JSON.stringify(embedding)}::vector AS distance FROM knowledge_snippets s
    WHERE s.business_id = ${businessId} AND s.id = ANY(${sql.param(ids)}::uuid[]) AND s.embedding IS NOT NULL
    ${fingerprint ? sql`AND s.embedding_fingerprint = ${fingerprint}` : sql``}
    ORDER BY distance, s.id LIMIT ${sql.raw(String(ENTRY_CANDIDATES))}`;
}

/**
 * Multi-phrasing entry semantic search: scans the scoped snippets once against
 * every phrasing embedding and returns each matched entry's minimum distance.
 */
export function entrySemanticMultiSearchStatement(businessId: string, entryIds: readonly string[], embeddings: readonly number[][], fingerprint?: string) {
  const ids = entryIds.filter((id) => UUID.test(id));
  if (!ids.length) return null;
  const vectors = sql.join(embeddings.map(embedding => sql`${JSON.stringify(embedding)}`), sql`, `);
  return sql`WITH queries(phrasing_idx, vec) AS (
      SELECT ordinality::int - 1, v::vector
      FROM unnest(ARRAY[${vectors}]::text[]) WITH ORDINALITY AS t(v, ordinality)
    ),
    per_phrasing AS (
      SELECT s.id, s.embedding <=> q.vec AS distance,
        row_number() OVER (PARTITION BY q.phrasing_idx ORDER BY s.embedding <=> q.vec, s.id) AS pos
      FROM knowledge_snippets s CROSS JOIN queries q
      WHERE s.business_id = ${businessId} AND s.id = ANY(${sql.param(ids)}::uuid[]) AND s.embedding IS NOT NULL
      ${fingerprint ? sql`AND s.embedding_fingerprint = ${fingerprint}` : sql``}
    )
    SELECT id, min(distance) AS distance
    FROM per_phrasing
    WHERE pos <= ${sql.raw(String(ENTRY_CANDIDATES))}
    GROUP BY id
    ORDER BY distance, id`;
}

const SEARCH_FAILURE_REASONS = ["embedding_unavailable", "embedding_timeout", "invalid_embedding"] as const;
type SearchFailureReason = typeof SEARCH_FAILURE_REASONS[number] | "statement_timeout" | "query_failed";

/**
 * Why one side of a search failed, for telemetry and logs. It never returns
 * the error's text: a failed query's message lists its parameters, the
 * caller's words among them.
 */
function searchFailureReason(error: unknown): SearchFailureReason {
  const known = SEARCH_FAILURE_REASONS.find(reason => error instanceof Error && error.message === reason);
  if (known) return known;
  // PostgreSQL's query_canceled, which a statement timeout raises. The driver's error can sit under the ORM's.
  for (let cause = error, depth = 0; cause instanceof Object && depth < 4; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    if ((cause as { code?: unknown }).code === "57014") return "statement_timeout";
  }
  return "query_failed";
}

/** How many fused candidates a reranked search reads. */
const RERANK_CANDIDATES = 18;
/** How long a search waits for the reranker before it keeps its own order. */
const RERANK_TIMEOUT_MS = 2500;
const rerankDuration = ragMeter.createHistogram("rag.rerank.duration_ms", { unit: "ms" });

/** How a search's rerank went: what it picked, or why it kept the search's own order. */
type RerankReport = { reranker: string; outcome: "picked" | "none" | "failed"; durationMs: number };

/** Picks a search's passages from its fused candidates, given the entries' distances to the question. */
type KnowledgePick = (candidates: KnowledgePassage[], nearestEntries: Array<{ id: string; distance: number }>) => Promise<{ passages: KnowledgePassage[]; rerank?: RerankReport }>;

/** The most statements one search runs at once, each on its own pooled connection. */
const SEARCH_CONNECTIONS = 3;

/** Runs at most `limit` of the tasks it's given at once, the rest in the order they came. */
export function connectionLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (running >= limit) await new Promise<void>(resolve => waiting.push(resolve));
    running += 1;
    try {
      return await task();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

/** The most phrasings one search reads: the caller's words and two restatements. */
export const KNOWLEDGE_SEARCH_PHRASINGS = 3;

/** The caller's words, then up to two different restatements, each trimmed. */
export function searchPhrasings(query: string, restatements: readonly string[] = []): string[] {
  const phrasings: string[] = [];
  for (const phrasing of [query, ...restatements].map(text => text.trim().slice(0, 2000))) {
    if (phrasing && !phrasings.some(kept => kept.toLowerCase() === phrasing.toLowerCase())) phrasings.push(phrasing);
  }
  return phrasings.slice(0, KNOWLEDGE_SEARCH_PHRASINGS);
}

const pendingKnowledgeSearchTelemetry = new Set<Promise<void>>();

/** @internal Wait for any fire-and-forget search telemetry writes to settle in tests. */
export async function flushKnowledgeSearchTelemetry(): Promise<void> {
  while (pendingKnowledgeSearchTelemetry.size > 0) {
    await Promise.allSettled([...pendingKnowledgeSearchTelemetry]);
  }
}

export async function searchKnowledgeEvidence(
  context: DomainContext,
  input: { userId?: string; businessId: string; query: string; restatements?: readonly string[]; limit?: number; callId?: string; turnId?: string; agentId?: string | null; entryIds?: readonly string[]; pick?: KnowledgePick },
): Promise<{ matches: KnowledgePassage[]; entries?: Array<{ id: string; distance: number }>; mode: "hybrid" | "keyword"; outcome: "found" | "empty" | "unavailable"; failure?: "embedding_unavailable" | "search_unavailable"; durationMs: number }> {
  const startedAt = performance.now();
  const isNestedTransaction = typeof (context.db as { nestedIndex?: unknown }).nestedIndex === "number";
  const actor = { userId: input.userId, businessId: input.businessId, actorType: input.userId ? "operator" as const : "worker" as const };
  if (input.userId) await withBusinessTransaction(context.db, actor, tx => requireBusinessMembership(tx, { userId: input.userId!, businessId: input.businessId }));
  const query = input.query.trim().slice(0, 2000);
  const queries = searchPhrasings(query, input.restatements);
  const scope = { businessId: input.businessId, agentId: input.agentId ?? null };
  const select = sql`SELECT ${passageFields} ${passageFrom}`;
  const filters = passageFilters(scope);
  // Each statement holds a pooled connection, so one search runs SEARCH_CONNECTIONS at a time and many calls at once can't drain the pool.
  // A nested Drizzle PgTransaction shares a single pg Client, so serialize statements on it.
  const connection = connectionLimiter(isNestedTransaction ? 1 : SEARCH_CONNECTIONS);
  const execute = (statement: ReturnType<typeof sql>) => connection(() => withBusinessTransaction(context.db, actor, async tx => {
    await tx.execute(sql`SET LOCAL statement_timeout = '2000ms'`);
    return (await tx.execute<KnowledgePassage>(statement)).rows;
  }));
  // Run all phrasings' keyword queries in a single transaction instead of opening one per phrasing.
  const lexicalStatements = queries.map(phrasing => keywordSearchStatement(scope, knowledgeQueryTerms(phrasing)));
  const lexical: Promise<KnowledgePassage[][]> = lexicalStatements.some(Boolean)
    ? connection(() => withBusinessTransaction(context.db, actor, async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2000ms'`);
      const results: KnowledgePassage[][] = [];
      for (const statement of lexicalStatements) {
        results.push(statement ? (await tx.execute<KnowledgePassage>(statement)).rows : []);
      }
      return results;
    }))
    : Promise.resolve(lexicalStatements.map(() => []));
  const fingerprint = context.embeddings?.fingerprint;
  // One request embeds every phrasing.
  const queryEmbeddings = (async () => {
    if (!query || !context.embeddings) throw new Error("embedding_unavailable");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const embeddings = await Promise.race([
        context.embeddings.embed(queries),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("embedding_timeout")), 1800); }),
      ]);
      if (embeddings.length !== queries.length || embeddings.some(embedding => !embedding?.length || embedding.some(value => !Number.isFinite(value)))) throw new Error("invalid_embedding");
      return embeddings;
    } finally { if (timer) clearTimeout(timer); }
  })();
  // One fused scan across all phrasings' embeddings instead of scanning knowledge_chunks once per phrasing.
  const semantic: Promise<KnowledgePassage[][]> = queryEmbeddings.then(async embeddings => {
    if (embeddings.length === 1) return [await execute(semanticSearchStatement(scope, embeddings[0]!, fingerprint))];
    const rows = await execute(semanticMultiSearchStatement(scope, embeddings, fingerprint)) as Array<KnowledgePassage & { phrasingIndex?: number }>;
    const grouped: KnowledgePassage[][] = Array.from({ length: embeddings.length }, () => []);
    for (const row of rows) {
      const { phrasingIndex, ...passage } = row;
      const bucket = typeof phrasingIndex === "number" && phrasingIndex >= 0 && phrasingIndex < grouped.length ? grouped[phrasingIndex]! : grouped[0]!;
      bucket.push(passage);
    }
    return grouped;
  });
  // A price question also reads the pricing pages, ranked by the caller's own words' embedding when there is one.
  const priceQuestion = queries.some(isPriceQuestion);
  const pricing = priceQuestion
    ? queryEmbeddings.catch(() => null).then(async embeddings => (await execute(pricingPageSearchStatement(scope, embeddings?.[0] ?? null, fingerprint))).filter(isPricingPassage))
    : Promise.resolve([]);
  // The entries given, by meaning: one scan across all phrasings instead of one query per phrasing.
  const entries = queryEmbeddings.then(async embeddings => {
    if (!input.entryIds?.length) return [];
    const statement = embeddings.length === 1
      ? entrySemanticSearchStatement(input.businessId, input.entryIds, embeddings[0]!, fingerprint)
      : entrySemanticMultiSearchStatement(input.businessId, input.entryIds, embeddings, fingerprint);
    if (!statement) return [];
    const rows = await execute(statement) as unknown as Array<{ id: string; distance: number }>;
    return rows.map((row) => ({ id: row.id, distance: Number(row.distance) })).sort((a, b) => a.distance - b.distance);
  });
  const [lexicalResult, semanticResult, pricingResult, entryResult] = await Promise.allSettled([lexical, semantic, pricing, entries]);
  const mode = semanticResult.status === "fulfilled" ? "hybrid" as const : "keyword" as const;
  // Every phrasing's lists count alike.
  const lexicalLists = lexicalResult.status === "fulfilled" ? lexicalResult.value : [];
  let candidates = fuseKnowledgeRanks([
    ...lexicalLists,
    ...(semanticResult.status === "fulfilled" ? semanticResult.value : []),
  ], input.pick ? RERANK_CANDIDATES : Math.min(6, Math.max(1, input.limit ?? 6)), priceQuestion ? { priceQuestion, pricingPages: pricingResult.status === "fulfilled" ? pricingResult.value : [], keywordMatches: new Set(lexicalLists.flat().map(p => p.chunkId)) } : { priceQuestion });
  let rerank: RerankReport | undefined;
  if (input.pick) ({ passages: candidates, rerank } = await input.pick(candidates, entryResult.status === "fulfilled" ? entryResult.value : []));
  // Recheck revisions after parallel retrieval so an in-flight edit cannot label old chunks as current.
  let validationFailed = false;
  const current = candidates.length ? await execute(sql`${select} WHERE ${filters} AND (${sql.join(candidates.map(p => sql`(c.document_id = ${p.documentId} AND d.revision = ${p.sourceRevision} AND c.sequence BETWEEN ${p.sequence - 1} AND ${p.sequence + 1})`), sql` OR `)})`).catch(() => { validationFailed = true; return []; }) : [];
  const valid = new Map(current.map(p => [p.chunkId, p]));
  // Reserve the ranked primary passages first. Neighbors must not crowd out distinct candidates.
  const matches = withinKnowledgeBudget(candidates.filter(p => valid.has(p.chunkId)), KNOWLEDGE_SEARCH_TOKEN_BUDGET, p => JSON.stringify(p));
  for (let index = 0; index < matches.length; index += 1) {
    const p = matches[index]!;
    const neighbors = current.filter(row => row.documentId === p.documentId && row.sourceRevision === p.sourceRevision && Math.abs(row.sequence - p.sequence) <= 1).sort((a, b) => a.sequence - b.sequence);
    const expanded = { ...p, supportingChunkIds: neighbors.map(row => row.chunkId), content: neighbors.map(row => row.content).join("\n\n") };
    const proposed = matches.map((match, candidateIndex) => candidateIndex === index ? expanded : match);
    if (proposed.reduce((sum, match) => sum + countKnowledgeTokens(JSON.stringify(match) + "\n"), 0) <= KNOWLEDGE_SEARCH_TOKEN_BUDGET) matches[index] = expanded;
  }
  const failed = validationFailed || (lexicalResult.status === "rejected" && semanticResult.status === "rejected");
  const outcome = matches.length ? "found" as const : failed ? "unavailable" as const : "empty" as const;
  const durationMs = performance.now() - startedAt;
  searchDuration.record(durationMs, { operation: "knowledge.search", mode, outcome });
  searchResultCount.record(matches.length, { operation: "knowledge.search", mode, outcome });
  const keywordFailure = lexicalResult.status === "rejected" ? searchFailureReason(lexicalResult.reason) : undefined;
  const semanticFailure = semanticResult.status === "rejected" ? searchFailureReason(semanticResult.reason) : undefined;
  const pricingFailure = pricingResult.status === "rejected" ? searchFailureReason(pricingResult.reason) : undefined;
  // A deployment without an embedding provider searches by keyword alone, so that isn't worth a warning on every search.
  for (const [side, reason] of [["keyword", keywordFailure], ["semantic", semanticFailure], ["pricing", pricingFailure]] as const) {
    if (reason && reason !== "embedding_unavailable") console.warn("knowledge.search_side_failed", { businessId: input.businessId, side, reason, mode, outcome });
  }
  // Fire-and-forget telemetry on pooled connections so live voice callers and chat visitors never
  // wait on product_events writes. Inside a caller-owned PgTransaction, await before returning so
  // the write never collides with subsequent queries or rollback on the same pg Client.
  const telemetryWrite = recordProductEventBestEffort(context, {
    name: "knowledge.search_executed",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    // The same actor the search ran as. As system, the worker role can't read the business, and the event is skipped.
    actorType: input.userId ? "system" : "worker",
    properties: {
      mode, outcome, resultCount: matches.length, durationMs: Math.round(durationMs), fallbackUsed: mode === "keyword",
      ...(keywordFailure ? { keywordFailure } : {}),
      ...(semanticFailure ? { semanticFailure } : {}),
      ...(rerank ? { reranker: rerank.reranker, rerankOutcome: rerank.outcome, rerankDurationMs: Math.round(rerank.durationMs) } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
    },
  }).catch(() => undefined);
  if (isNestedTransaction) {
    await telemetryWrite;
  } else {
    pendingKnowledgeSearchTelemetry.add(telemetryWrite);
    void telemetryWrite.finally(() => pendingKnowledgeSearchTelemetry.delete(telemetryWrite));
  }
  return { matches, entries: entryResult.status === "fulfilled" ? entryResult.value : [], mode, outcome, durationMs, ...(failed ? { failure: "search_unavailable" as const } : semanticResult.status === "rejected" ? { failure: "embedding_unavailable" as const } : {}) };
}

export async function loadLatestBusinessSnapshot(
  context: DomainContext,
  input: { businessId: string },
): Promise<BusinessContextSnapshot | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx
      .select({ snapshot: businessContextSnapshots.snapshot })
      .from(businessContextSnapshots)
      .where(eq(businessContextSnapshots.businessId, input.businessId))
      .orderBy(desc(businessContextSnapshots.generatedAt))
      .limit(1);

    if (!row || typeof row.snapshot !== "object" || row.snapshot === null || Array.isArray(row.snapshot)) {
      return null;
    }

    return row.snapshot as BusinessContextSnapshot;
  });
}

/** A rule as the snapshot lists it, with its channel when it's kept to one. */
function ruleSummary(row: typeof agentRules.$inferSelect): AgentRuleSummary {
  return { id: row.id, title: row.title, content: row.content, order: row.sortOrder, ...(row.channel ? { channel: row.channel } : {}) };
}

/**
 * The fields each agent sets for itself. A missing row gives today's defaults
 * for a business with no agent. The deprecated instruction columns stay
 * unread: what an owner wrote for one channel is a rule kept to it, so the
 * snapshot builder fills in the default text.
 */
function snapshotAgentFields(agent: typeof agents.$inferSelect | undefined) {
  const staffFirstMode = normalizeStaffFirstMode(agent?.staffFirstMode);
  return {
    voice: normalizeAgentVoice(agent?.voice),
    tone: agent?.tone ?? "professional",
    bookingPolicy: agent?.bookingPolicy ?? "Confirm availability before booking.",
    appointmentChangePolicy: normalizeAppointmentChangePolicy(agent?.appointmentChangePolicy),
    bookingMode: normalizeBookingMode(agent?.bookingMode),
    transferPolicy: { mode: normalizeTransferMode(agent?.transferMode), ...(agent?.transferNumber ? { transferNumber: agent.transferNumber } : {}) },
    ...(staffFirstMode !== "never" && agent?.staffFirstNumber ? {
      staffFirstPolicy: {
        mode: staffFirstMode,
        number: agent.staffFirstNumber,
        ringSeconds: agent.staffFirstRingSeconds,
        ...(agent.staffFirstMessage ? { message: agent.staffFirstMessage } : {}),
        ...(agent.staffFirstHandoverMessage ? { handoverMessage: agent.staffFirstHandoverMessage } : {}),
      },
    } : {}),
  };
}

/**
 * One agent as the snapshot lists it, read from its rows with its own scoped
 * knowledge (shared minus what it turned off, plus its own), for a call already
 * under way on an agent the snapshot no longer lists because it was archived.
 * Null when the business has no such agent.
 */
export async function loadSnapshotAgent(
  context: DomainContext,
  input: { businessId: string; agentId: string; business: Pick<BusinessContextSnapshot, "displayName" | "timezone"> },
): Promise<SnapshotAgent | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select().from(agents).where(and(eq(agents.businessId, input.businessId), eq(agents.id, input.agentId))).limit(1);
    if (!row) return null;
    const rules = await tx.select().from(agentRules).where(and(eq(agentRules.businessId, input.businessId), eq(agentRules.agentId, input.agentId), eq(agentRules.active, true))).orderBy(asc(agentRules.sortOrder), asc(agentRules.createdAt), asc(agentRules.id));
    const fields = snapshotAgentFields(row);
    const instructions = agentInstructions(input.business, { tone: fields.tone });
    // Always its own knowledge: without it, snapshotForAgent would fall back to the default agent's, own FAQs included.
    const knowledge = await snapshotKnowledge(tx, input.businessId, { agentId: row.id });
    return { id: row.id, name: row.name, isDefault: row.isDefault, greeting: row.greeting, ...fields, ...instructions, rules: snapshotRules(rules.map(ruleSummary)), phoneNumber: null, ...knowledge };
  });
}

/**
 * Looks a question up the way the agent does: the passages search finds in
 * the scope's websites and files, and the text entries and FAQs that match
 * the question's words or meaning, ranked together within the token budget.
 * `restatements` are up to two more phrasings of the question, such as the
 * business's own terms for what the caller asked; every phrasing is searched
 * at once and their results fused. The agent passes the entries its snapshot
 * holds; without them, the scope's entries are read as the snapshot reads
 * them. When search fails, matching entries still answer, and the outcome is
 * unavailable only with nothing to return.
 *
 * With `rerank`, as in written conversations, the context's reranker reads
 * the search's best 18 passages and the matching entries and picks up to 6,
 * best first. A reranker that picks none, fails, or takes longer than
 * RERANK_TIMEOUT_MS leaves the search's own order. Calls don't rerank: the
 * caller is waiting.
 */
export async function searchAgentKnowledge(
  context: DomainContext,
  input: { businessId: string; query: string; restatements?: readonly string[]; agentId?: string | null; callId?: string; entries?: readonly KnowledgeEntry[]; rerank?: boolean },
): Promise<{ outcome: "found" | "empty" | "unavailable"; matches: KnowledgeLookupMatch[] }> {
  const entries = input.entries ?? await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => (await snapshotKnowledge(tx, input.businessId, knowledgeScopeFor(input.agentId))).knowledgeSnippets);
  const phrasings = searchPhrasings(input.query, input.restatements);
  const reranker = input.rerank ? context.reranker : undefined;
  // The reranker's picks, passages by chunk id and entries by id, best first; null when it didn't answer.
  let picked: Array<{ kind: "document" | "entry"; id: string }> | null = null;
  const pick: KnowledgePick | undefined = reranker ? async (candidates, nearestEntries) => {
    const entryMatches = rankKnowledgeEntries(entries, phrasings, nearestEntries).slice(0, 6);
    const pool = [...entryMatches.map((entry) => ({ kind: "entry" as const, id: entry.sourceId, title: entry.title, text: entry.text })), ...candidates.map((passage) => ({ kind: "document" as const, id: passage.chunkId, title: passage.title, text: passage.content }))];
    // Nothing found, nothing to order.
    if (!pool.length) return { passages: [] };
    const startedAt = performance.now();
    const report = (outcome: RerankReport["outcome"]): RerankReport => {
      const durationMs = performance.now() - startedAt;
      rerankDuration.record(durationMs, { operation: "knowledge.rerank", reranker: reranker.name, outcome });
      return { reranker: reranker.name, outcome, durationMs };
    };
    try {
      const order = await reranker.rerank({ question: phrasings.join(" / "), candidates: pool.map(({ title, text }) => ({ title, text })), limit: 6, signal: AbortSignal.timeout(RERANK_TIMEOUT_MS) });
      // Only an index into the pool names a candidate, so a reranker can reorder what the search found but never add to it.
      const chosen = [...new Set(order)].flatMap((index) => Number.isInteger(index) && pool[index] ? [{ kind: pool[index].kind, id: pool[index].id }] : []);
      // A reranker that finds nothing helping keeps the search's order: trusting it emptied an answerable question in one benchmark run of three.
      if (!chosen.length) return { passages: candidates.slice(0, 6), rerank: report("none") };
      picked = chosen;
      const documents = new Set(chosen.filter((item) => item.kind === "document").map((item) => item.id));
      return { passages: candidates.filter((passage) => documents.has(passage.chunkId)), rerank: report("picked") };
    } catch {
      // A slow or failed reranker leaves the search's own order.
      return { passages: candidates.slice(0, 6), rerank: report("failed") };
    }
  } : undefined;
  const evidence = await searchKnowledgeEvidence(context, { businessId: input.businessId, query: input.query, restatements: input.restatements ?? [], limit: 6, agentId: input.agentId ?? null, entryIds: entries.map((entry) => entry.id), ...(input.callId ? { callId: input.callId } : {}), ...(pick ? { pick } : {}) }).catch(() => null);
  const ranked = rankKnowledgeEntries(entries, phrasings, evidence?.entries ?? []);
  if (!picked || !evidence) return knowledgeLookupResult(evidence, ranked);
  return rerankedLookupResult(evidence, picked, entries);
}

type SnapshotKnowledge = { knowledgeSnippets: KnowledgeSnippet[]; knowledgeDigest: string };

/** The FAQs, text and document digest one scope answers from, as the snapshot stores them. */
async function snapshotKnowledge(tx: DatabaseTransaction, businessId: string, scope: KnowledgeScope): Promise<SnapshotKnowledge> {
  const snippets = await tx.select().from(knowledgeSnippets).where(and(eq(knowledgeSnippets.businessId, businessId), snippetInScope("knowledge_snippets", businessId, scope))).orderBy(desc(knowledgeSnippets.priority), desc(knowledgeSnippets.updatedAt), asc(knowledgeSnippets.id)).limit(MAX_KNOWLEDGE_SNIPPETS_PER_SNAPSHOT);
  const documents = await tx.select({ title: knowledgeDocuments.title, sourceUrl: knowledgeDocuments.sourceUrl, tags: knowledgeDocuments.tags, revision: knowledgeDocuments.revision }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.businessId, businessId), eq(knowledgeDocuments.status, "indexed"), documentInScope("knowledge_documents", businessId, scope))).orderBy(desc(knowledgeDocuments.updatedAt), asc(knowledgeDocuments.id)).limit(40);
  return {
    knowledgeSnippets: snippets.map((row) => ({ id: row.id, title: row.title, content: row.content, tags: row.tags, priority: row.priority })),
    knowledgeDigest: withinKnowledgeBudget(documents, 1600, row => JSON.stringify(row)).map(row => JSON.stringify(row)).join("\n"),
  };
}

/** Whether any agent of the business has knowledge of its own or turned shared knowledge off. Without, every agent reads the same. */
async function hasAgentKnowledge(tx: DatabaseTransaction, businessId: string): Promise<boolean> {
  const result = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM knowledge_documents WHERE business_id = ${businessId} AND agent_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM knowledge_snippets WHERE business_id = ${businessId} AND agent_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM agent_knowledge_exclusions WHERE business_id = ${businessId}) AS found`);
  return Boolean(result.rows[0]?.found);
}

export async function refreshBusinessSnapshot(
  context: DomainContext,
  input: { businessId: string },
): Promise<string> {
  const startedAt = performance.now();
  let builtSnapshot: BusinessContextSnapshot | undefined;
  const version = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [business, profile, agentRows] = await inOrder([
      () => tx.select().from(businesses).where(eq(businesses.id, input.businessId)).limit(1),
      () => tx.select().from(agents).where(defaultAgentOf(input.businessId)).limit(1),
      () => tx.select().from(agents).where(and(eq(agents.businessId, input.businessId), isNull(agents.archivedAt))).orderBy(desc(agents.isDefault), asc(agents.createdAt), asc(agents.id)),
    ]);
    if (!business[0]) {
      throw new Error("Business not found.");
    }
    const [hours, closureRows, serviceRows, ruleRows, numbers, employeeRows, assignments, customized] = await inOrder([
      () => tx.select().from(businessHours).where(and(eq(businessHours.businessId, input.businessId), isNull(businessHours.staffId))).orderBy(asc(businessHours.dayOfWeek), asc(businessHours.openMinutes)),
      () => tx.select().from(closures).where(and(eq(closures.businessId, input.businessId), isNull(closures.staffId))).orderBy(asc(closures.startsAt)),
      () => tx.select().from(services).where(and(eq(services.businessId, input.businessId), eq(services.active, true))).orderBy(asc(services.name)),
      () => tx.select().from(agentRules).where(and(eq(agentRules.businessId, input.businessId), eq(agentRules.active, true))).orderBy(asc(agentRules.sortOrder), asc(agentRules.createdAt), asc(agentRules.id)),
      () => tx.select().from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.status, "active"))).orderBy(desc(phoneNumbers.createdAt), asc(phoneNumbers.id)),
      () => listBookableEmployees(tx, input.businessId),
      () => tx.select({ staffId: staffServiceAssignments.staffId, serviceId: staffServiceAssignments.serviceId }).from(staffServiceAssignments).where(eq(staffServiceAssignments.businessId, input.businessId)),
      () => hasAgentKnowledge(tx, input.businessId),
    ]);
    const schedules = await loadStaffSchedules(tx, { businessId: input.businessId, staffIds: employeeRows.map((row) => row.staffId), timezone: business[0].timezone });
    // After a downgrade, agents past the plan's limit keep their channels and the default agent answers them.
    const paused = pausedAgentIds(await loadEntitlement(tx, input.businessId), agentRows);
    const currentProfile = profile[0];
    // The flat knowledge is the default agent's. Another agent carries its own only when it differs.
    const defaultKnowledge = await snapshotKnowledge(tx, input.businessId, knowledgeScopeFor(currentProfile?.id));
    const agentKnowledge = new Map<string, SnapshotKnowledge>();
    if (customized) {
      for (const row of agentRows) {
        if (row.id === currentProfile?.id || paused.has(row.id)) continue;
        const own = await snapshotKnowledge(tx, input.businessId, { agentId: row.id });
        if (JSON.stringify(own) !== JSON.stringify(defaultKnowledge)) agentKnowledge.set(row.id, own);
      }
    }
    // The number an agent gives out and answers on, never another agent's. A number with no agent yet belongs to the default agent.
    const phoneNumberOf = (agentId: string | undefined) => numbers.find((number) => number.status === "active" && number.voiceEnabled && (number.agentId ?? currentProfile?.id) === agentId)?.e164;
    const phoneNumber = phoneNumberOf(currentProfile?.id);
    // The number customer texts come from, so the agent offers texts only to
    // callers it can reach: the shared sender on cloud, the business's own
    // SMS number when self-hosted.
    const smsNumber = await resolveSmsSender(tx, input.businessId);
    const version = `${Date.now()}`;
    const defaultLocale = normalizeRuntimeLocale(business[0].defaultLocale);

    // A rule with no agent yet belongs to the default agent.
    const rulesOf = (agentId: string) => ruleRows.filter((row) => (row.agentId ?? currentProfile?.id) === agentId);
    const defaultRules = currentProfile ? rulesOf(currentProfile.id) : ruleRows;
    builtSnapshot = buildBusinessContextSnapshot({
      businessId: input.businessId,
      version,
      generatedAt: new Date().toISOString(),
      displayName: business[0].name,
      ...(business[0].legalName ? { legalName: business[0].legalName } : {}),
      timezone: business[0].timezone,
      defaultLocale,
      ...(business[0].teamLocale ? { teamLocale: normalizeRuntimeLocale(business[0].teamLocale) } : {}),
      businessType: ["clinic", "repair_shop", "salon", "service_company"].includes(business[0].businessType) ? business[0].businessType as BusinessContextSnapshot["businessType"] : "other",
      telemetryEnabled: business[0].telemetryEnabled,
      ...(phoneNumber ? { phoneNumber } : {}),
      ...(smsNumber ? { smsNumber } : {}),
      greeting: currentProfile?.greeting ?? defaultGreeting(business[0].name, defaultLocale),
      ...snapshotAgentFields(currentProfile),
      // A sign-up placeholder says nothing about the business, so prompts get no summary until AI or a person writes one.
      summary: business[0].summarySource !== "placeholder" ? business[0].summary : "",
      knowledgeDigest: defaultKnowledge.knowledgeDigest,
      hours: hours.map((row) => ({ dayOfWeek: row.dayOfWeek, openMinutes: row.openMinutes, closeMinutes: row.closeMinutes })),
      closures: closureRows.map((row) => ({ startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), reason: row.reason })),
      services: serviceRows.map((row) => ({
        id: row.id, name: row.name, durationMinutes: row.durationMinutes, bookable: row.bookable !== false,
        ...(row.description ? { description: row.description } : {}),
        ...(row.syncSource === "calendar" ? { calendarLinked: true as const } : {}),
        ...(row.syncSource === "calendar" && row.meetingLink ? { meetingLink: true as const } : {}),
        ...(servicePriceFromColumns(row, business[0]!.currency) ? { price: servicePriceFromColumns(row, business[0]!.currency)! } : {}),
        ...(row.localizedNames ? { localizedNames: Object.fromEntries(runtimeLocales.flatMap((locale) => typeof row.localizedNames?.[locale] === "string" ? [[locale, row.localizedNames[locale]]] : [])) } : {}),
      })),
      rules: defaultRules.map(ruleSummary),
      agents: agentRows.map((row) => ({ id: row.id, name: row.name, isDefault: row.isDefault, greeting: row.greeting, ...snapshotAgentFields(row), rules: rulesOf(row.id).map(ruleSummary), phoneNumber: phoneNumberOf(row.id) ?? null, ...(paused.has(row.id) ? { paused: true } : {}), ...agentKnowledge.get(row.id) })),
      employees: employeeRows.map((row) => {
        const assigned = new Set(assignments.filter((assignment) => assignment.staffId === row.staffId).map((assignment) => assignment.serviceId));
        const names = serviceRows.filter((service) => service.bookable !== false && assigned.has(service.id)).map((service) => service.name);
        const { hours: ownHours, timeOff } = schedules.get(row.staffId)!;
        return { name: row.name, ...(names.length ? { services: names } : {}), ...(ownHours ? { hours: ownHours } : {}), ...(timeOff.length ? { timeOff } : {}) };
      }),
      snippets: defaultKnowledge.knowledgeSnippets,
      pronunciations: storedPronunciations(business[0].pronunciations),
    });
    await tx.insert(businessContextSnapshots).values({ businessId: input.businessId, version, snapshot: builtSnapshot as unknown as Record<string, unknown> });
    // Readers only use the newest row. now() is this transaction's start, the
    // generated_at just stored, so a newer refresh committed meanwhile is kept.
    await tx.delete(businessContextSnapshots).where(and(eq(businessContextSnapshots.businessId, input.businessId), lt(businessContextSnapshots.generatedAt, sql`now()`)));
    await enqueueOutbox(tx, {
      topic: "realtime.publish",
      businessId: input.businessId,
      aggregateType: "business_context_snapshot",
      aggregateId: input.businessId,
      dedupeKey: `snapshot:${input.businessId}:${version}`,
      payload: { type: "knowledge.progressed", entityId: input.businessId, version },
    });
    return version;
  });
  if (context.snapshotCache && builtSnapshot) {
    await context.snapshotCache.set(input.businessId, builtSnapshot).catch(() => undefined);
  }
  snapshotRefreshDuration.record(performance.now() - startedAt, { operation: "snapshot.refresh" });
  if (builtSnapshot) snapshotSize.record(Buffer.byteLength(JSON.stringify(builtSnapshot), "utf8"), { operation: "snapshot.refresh" });
  await recordProductEventBestEffort(context, {
    name: "business.snapshot_refreshed",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: {},
  });
  return version;
}

/**
 * Counts the indexed text the agent searches, in UTF-8 bytes. Uploaded
 * files don't count: a PDF's images and layout take space the agent never reads.
 */
export async function getKnowledgeStorageUsageBytes(tx: DatabaseTransaction, businessId: string, options: { excludeDocumentId?: string } = {}): Promise<number> {
  const [extracted] = await tx.select({ bytes: sql<number>`coalesce(sum(octet_length(${knowledgeChunks.content})), 0)` }).from(knowledgeChunks)
    .where(and(eq(knowledgeChunks.businessId, businessId), ...(options.excludeDocumentId ? [ne(knowledgeChunks.documentId, options.excludeDocumentId)] : [])));
  return Number(extracted?.bytes ?? 0);
}

export function knowledgeStorageLimitMessage(limitBytes: number): string {
  return `Knowledge storage limit reached. ${Math.ceil(limitBytes / 1024 / 1024)} MB of text is included on this plan.`;
}

/** Refuses new knowledge for a business whose plan already holds all the text it includes. */
export class KnowledgeStorageLimitError extends Error {
  constructor(limitBytes: number) {
    super(knowledgeStorageLimitMessage(limitBytes));
    this.name = "KnowledgeStorageLimitError";
  }
}

/** Where a website import's bell item opens: the agent's Specific knowledge for a source one agent owns, or Knowledge, the kind's page, for a shared one. */
function websiteImportHref(agentId: string | null): string | null {
  return agentId ? `/agents/${agentId}/knowledge` : null;
}

function websiteImportFailedKey(documentId: string): string {
  return `website_import_failed:${documentId}`;
}

/** The site a website import read, as the bell names it: its host without www. */
export function websiteImportSite(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url.slice(0, 120);
  }
}

/**
 * A dashboard website import finished: the bell says how many pages it read,
 * and an earlier failure of the same document clears. Runs in the
 * transaction that marks the import completed.
 */
export async function postWebsiteImportFinishedInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string; websiteIngestionJobId: string; revision: number; url: string; pages: number }): Promise<void> {
  await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, keys: [websiteImportFailedKey(input.documentId)] });
  const [document] = await tx.select({ agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1);
  await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "website_import_finished", key: `website_import_finished:${input.websiteIngestionJobId}:${input.revision}`, params: { site: websiteImportSite(input.url), pages: input.pages }, href: websiteImportHref(document?.agentId ?? null) });
}

/**
 * A weekly refresh of a website finished: the bell names the site and how
 * many of its pages changed, came in or went. One item per website and run,
 * in the transaction that marks the refresh completed.
 */
export async function postWebsiteRefreshedInTransaction(tx: DatabaseTransaction, input: { businessId: string; documentId: string; revision: number; url: string; updated: number; added: number; removed: number }): Promise<void> {
  const [document] = await tx.select({ agentId: knowledgeDocuments.agentId }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId))).limit(1);
  await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "website_refreshed", key: `website_refreshed:${input.documentId}:${input.revision}`, params: { site: websiteImportSite(input.url), updated: input.updated, added: input.added, removed: input.removed }, href: websiteImportHref(document?.agentId ?? null) });
}
