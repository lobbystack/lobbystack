import { createHash, randomUUID } from "node:crypto";
import Redis from "ioredis";
import { and, eq, gte, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { UnrecoverableError } from "bullmq";

import { hasSummarizableTranscript, type BusinessHoursExtractor, type BusinessProfileWriter, type CallSummarizer } from "@lobbystack/agent-core";
import { realtimeEventSchema, type JobEnvelope } from "@lobbystack/contracts";
import { HOST_EMAIL_BRAND, billingMeterEventNames, detectSiteLanguage, emailSender, getPolarMeteredUsagePayload, intlLocale, isUuid, normalizeRuntimeLocale, parseDeploymentMode, parseEmailBrandReference, extraNumbersProductId, partnerFeatures, partnerTierProductId, WEBSITE_NOT_FOUND_ERROR, type BillingUsageKind, type EmailBrandReference, type ProductUpdateEntry } from "@lobbystack/shared";
import { appointments, calls, contacts, enqueueOutbox, knowledgeChunks, knowledgeDocuments, messages, notifications, phoneNumbers, storageObjects, websiteIngestionJobs, withBusinessTransaction, type Database, type DatabaseTransaction } from "@lobbystack/db";
import { enqueueKnowledgeDerivedRefresh, finishBusinessProfileRegenerate, forgetStaleRetiredCalendarTokens, loadBusinessHoursInput, loadBusinessProfileInput, markBusinessHoursChecked, websiteExcludedPageUrls, recordBusinessProfileGenerated, resetGeneratedBusinessProfile, saveGeneratedBusinessHours, saveGeneratedBusinessProfile, type ProfileRegenerateOutcome } from "@lobbystack/domain";
import { billingCheckoutLeaseEndsAt, checkKnowledgeStorageLimit, claimBillingCheckoutRequest, countPublishableOutboxMessages, deferBillingCheckoutRequest, deleteCallRecordingForRetention, deleteExpiredObjectsForBusiness, deleteStoredObjects, deleteSentProductEventsBefore, expireProspectDemos, finalizeConversationSession, loadCallSummaryInput, generateAffiliatePayoutRun, indexCrawledWebsitePage, indexDocumentText, loadBillingCheckoutRequest, loadBillingUsageEvent, loadPendingProductEvents, markBillingCheckoutCreated, markBillingCheckoutFailed, markBillingUsageSynced, markKnowledgeDocumentFailed, markProductEventsSent, reconcileBillingProviderEvent, recordAiGenerationEvent, recordCallProviderPricing, loadLiveCallForPricing, recordProductEvent, recordSmsProviderPricing, refreshBusinessSnapshot, runPrivacyRetentionSweep, updateNotificationDeliveryStatus, updateOperatorNotificationDeliveryStatus, chunkText, embeddingInputsForChunk, hashContent, upsertWebsiteDocument, planReminderOf, queuePlanReminderEmail, queueWelcomeEmail, type GeneratedCallSummary } from "@lobbystack/domain";
import { PRODUCT_UPDATE_ENTRIES, markNumberMissingAtCarrier, postNumberReleasedInTransaction, postProductUpdates, pruneNumberTrialMarks, listAllBusinessIds, reconcileCarrierNumbers, type CarrierReconciliation } from "@lobbystack/domain";
import { deliverOutbound, markFeedbackEmailFailed, markFeedbackEmailSent, queueDailyOperatorSummaries, refreshUnitEconomicsMonth } from "@lobbystack/domain";
import { NUMBER_ORDER_MAX_WAIT_MS, purchaseRegistrationFor, claimNumberProvisioning, completeNumberProvisioning, deferNumberProvisioning, desiredNumberRouting, refreshStaleRefusedCallForwards, enqueueNumberRouting, resolveRefusedCallForward, failNumberProvisioning, isSharedSmsSender, loadNumberReleaseEmail, loadNumberTrialEmail, numberProvisioningLeaseEndsAt, queueNumberWaitlistEmails, sharedSmsSender, sweepNumberReleases, sweepNumberTrial } from "@lobbystack/domain";
import { createWebhookSender, processWebhookDelivery, pruneApiHistory, prunePartnerApiIdempotencyKeys, type WebhookSender } from "@lobbystack/domain";
import { LIVE_RECORDING_ATTEMPTS, TRANSFERRED_CALL_MAX_MS, loadTransferredCall, listBusinessesWithOpenLiveCalls, listOpenLiveCalls, liveCallHasRecording, persistCallRecording, retryLiveCallRecording, type OpenLiveCall } from "@lobbystack/domain";
import { applySiteLanguageInTransaction, closePassedAppointmentRequests, expireTeamRequest, postWebsiteImportFinishedInTransaction, postWebsiteRefreshedInTransaction, websitePageUrl, websitePageUrls } from "@lobbystack/domain";
import { endFailedWebsiteRefresh, queueDueWebsiteRefreshes, replaceWebsitePagesInTransaction, reuseUnchangedWebsitePage, websiteCrawlLocale } from "@lobbystack/domain";
import { emptyRefreshCounts, loadStoredWebsitePages, recordWebsiteRefreshed, refreshAfterCheck, refreshBeforeCheck, reserveWebsiteRefreshPages, saveWebsitePageSignals, stopWebsiteRefreshesToday, type RefreshDecision, type WebsitePageCheck, type WebsitePageSignals } from "@lobbystack/domain";
import { checkWebsitePage } from "@lobbystack/providers/crawling/pageChanges";
import { cleanPageMarkdown } from "@lobbystack/providers/crawling/pageMarkdown";
import { pageExclusionKey } from "@lobbystack/providers/crawling/pageSelection";
import type { PublicTextFetcher } from "@lobbystack/providers/crawling/publicFetch";
import { syncBusinessOverage, PROVIDER_RETRY_WINDOW_MS, providerRetryDelayMs } from "@lobbystack/domain";
import { advancePartnerLifecycles, claimPartnerCheckoutRequest, deferPartnerCheckoutRequest, keepPartnerTrialNumber, loadPartnerCheckoutRequest, loadPoolUsageEvent, markPartnerCheckoutCreated, markPartnerCheckoutFailed, partnerBillingKey, partnerCheckoutLeaseEndsAt, reconcilePartnerTier, settleExtraNumberCharges, settlePartnerNumberCharges } from "@lobbystack/domain";
import { extraNumbersSubscriptionChange, loadExtraNumbersCheckoutRequest, syncPolarBilling } from "@lobbystack/domain";
import type { SubscriptionPages } from "@lobbystack/shared";
import { checkPartnerCustomDomains, provisionPartnerCustomDomain, removePartnerCustomHostname, type CustomDomainProviders } from "@lobbystack/domain";
import { brandForEmail, businessExists, businessGetsHostEmails, hostBrandFromEnvironment, isHostOnlyEmailTemplate, marketingEmailRecipient, marketingUnsubscribeLinks } from "@lobbystack/domain";
import type { DomainContext } from "@lobbystack/domain";
import { numberReleaseEmailSubject, numberTrialEmailSubject, isMarketingEmailTemplate, isPermanentSmtpRejection, isSmtpRecipientRejection, type EmailUnsubscribeLinks, type SmtpEmailProvider } from "@lobbystack/providers/email/smtp";
import { PolarRequestError } from "@lobbystack/providers/polar/polarBilling";
import type { RuntimeStorageProvider } from "@lobbystack/providers/storage/provider";
import { CARRIER_IDS, NumberOrderPendingError, isCarrierId, isCarrierNumberMissingError } from "@lobbystack/providers/telephony/types";
import type { Telephony } from "@lobbystack/providers/telephony/registry";
import type OpenAI from "openai";
import { throttledCrawlProgress, type CrawlProgressListener } from "./crawlProgress";
import { extractDocumentTextInThread, type OcrRecorder } from "./documentExtraction";
import { isLivePrototypeEnabled, type LiveRecoveryOutcome } from "./liveCalls";
import { deleteReleasedCalendarEvent, reconcileBusinessCalendar, retireCalendarWebhook, syncAppointmentCalendar, type CalendarProviders } from "./calendarJobs";
import { refreshInstagramToken, replyToInstagramMessage, sendInstagramMessage, type InstagramOperations } from "./instagramJobs";
import { replyToTextMessage } from "./textReplyJobs";
import { discardNumberRegistration, purchaseRegisteredNumber, sweepNumberRegistrations, syncNumberRegistration } from "./numberRegistrationJobs";
import { embedKnowledgeChunks, embedKnowledgeEntries, type KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings";
import { emitInfoLog, emitWarnLog, getMeter } from "@lobbystack/telemetry/node";
import { bucketOutboxBacklog, getPostHogDistinctIdForBusinessSystem, getPostHogDistinctIdForDeploymentSystem, redactTelemetryProperties, validateTelemetryEvent, type TelemetryProperties } from "@lobbystack/telemetry";

const ragMeter = getMeter("lobbystack-rag");
const extractionDuration = ragMeter.createHistogram("rag.extraction.duration_ms", { unit: "ms" });
const ocrDuration = ragMeter.createHistogram("rag.ocr.duration_ms", { unit: "ms" });
const recordOcr: OcrRecorder = (durationMs, attributes) => ocrDuration.record(durationMs, attributes);
const chunkCount = ragMeter.createHistogram("rag.chunk.count", { unit: "{chunk}" });
const embeddingFailures = ragMeter.createCounter("rag.embedding.failures", { unit: "{failure}" });
const indexDuration = ragMeter.createHistogram("rag.index.duration_ms", { unit: "ms" });
const sentProductEventRetentionMs = 7 * 24 * 60 * 60_000;
const sentProductEventRetentionBatchSize = 1_000;
const sentProductEventRetentionMaxBatches = 10;
const sentProductEventRetentionContinuationDelayMs = 10_000;
// The admin attaches a worker within seconds of a call's start, so a call this
// old with no attach lock has lost its worker.
const ORPHANED_LIVE_CALL_MIN_AGE_MS = 60_000;
// A release takes a minute at most, so a number still reclaiming after an hour lost its worker.
const STUCK_RECLAIM_MS = 60 * 60_000;

type JobExecution = {
  isFinalAttempt?: boolean;
  queueJobId?: string;
  queuedAtMs?: number;
};

type ProductEventRetentionContinuation = {
  before: Date;
  chainId: string;
  sequence: number;
};

export type WorkerDependencies = {
  domain: DomainContext;
  storage?: RuntimeStorageProvider;
  email?: Pick<SmtpEmailProvider, "sendTemplate">;
  /** The carriers: each number's own for operations on it, and the shared sender's for alert texts. `carriers` lists the ones with credentials. */
  telephony?: Pick<Telephony, "forNumber" | "alertSms"> & Partial<Pick<Telephony, "carriers">>;
  /** The dispatcher's connection, which lists every business for a job that reads them all. Without it, those jobs are skipped. */
  dispatcher?: Database;
  polar?: { recordUsage(input: { eventName: string; externalCustomerId: string; quantity: number; timestamp: string; idempotencyKey: string; businessId: string; usageKind: string }): Promise<void>; createCheckout?(input: { productId: string; customerEmail: string; externalCustomerId: string; successUrl: string; returnUrl: string; idempotencyKey?: string }): Promise<{ checkoutUrl: string; checkoutId: string }>; setCancelAtPeriodEnd?(input: { subscriptionId: string; cancelAtPeriodEnd: boolean }): Promise<void> };
  /** The daily billing sync's reads: Polar's subscriptions, and the dispatcher's list of businesses. Without both, it's skipped. */
  billingSync?: { polar: SubscriptionPages; dispatcher: Database };
  /** Sets partners' own domains up: Cloudflare for SaaS or Caddy, as partnerFeatures decides, and DNS for partners' TXT records. Without it, their jobs are skipped. */
  customDomains?: CustomDomainProviders;
  embeddings?: KnowledgeEmbeddingProvider;
  /**
   * Reads a website: up to limit pages, ranked by kind, in the given language or the site's own. A weekly refresh
   * lists the pages and scrapes only the ones that changed, when the crawler can. Neither reads a page in exclude.
   */
  crawler?: {
    crawl(input: { url: string; limit?: number; locale?: string | null; exclude?: readonly string[]; onProgress?: CrawlProgressListener }): Promise<Array<{ url: string; title?: string; markdown?: string; language?: string }>>;
    listPages?(input: { url: string; limit?: number; locale?: string | null; exclude?: readonly string[] }): Promise<{ pages: Array<{ url: string; lastModified?: string | null | undefined }>; fromSitemap: boolean }>;
    scrapePages?(input: { site: string; urls: string[]; onProgress?: CrawlProgressListener }): Promise<Array<{ url: string; title?: string; markdown?: string; language?: string }>>;
  };
  /** Reads a customer's page with a plain request, as the refresh checks it for changes. Without it, every refresh scrapes. */
  pageFetcher?: PublicTextFetcher;
  /** Calendar providers by name. Without one, its connections are left unsynced. */
  calendars?: CalendarProviders;
  /** Sends Instagram direct messages. Without it, Instagram replies are marked failed. */
  instagram?: InstagramOperations;
  productAnalytics?: { capture(events: Array<{ event: string; distinctId: string; properties: Record<string, unknown>; timestamp: string }>): Promise<void> };
  realtime?: Redis;
  /** The changelog entries the bell posts. Defaults to the ones bundled from apps/admin/content/changelog. */
  productUpdates?: readonly ProductUpdateEntry[];
  /** Downloads OpenAI's stored recording of a GPT-Live session. */
  liveSessions?: Pick<OpenAI["live"]["sessions"], "downloadRecording">;
  /** Takes over an open GPT-Live call in this worker process, when its own worker died. */
  recoverLiveCall?: (call: OpenLiveCall) => Promise<LiveRecoveryOutcome>;
  /** Writes the one-line call summary. Without it, calls keep the transcript heuristic. */
  callSummarizer?: CallSummarizer;
  businessProfileWriter?: BusinessProfileWriter;
  businessHoursExtractor?: BusinessHoursExtractor;
  /** Sends one signed webhook. Defaults to the SSRF-guarded HTTPS sender. */
  webhookSender?: WebhookSender;
  enqueueProductEventRetentionContinuation?: (input: {
    businessId: string;
    before: Date;
    chainId: string;
    sequence: number;
    availableAt: Date;
  }) => Promise<void>;
};

export type JobResult = { status: "completed" | "skipped"; entityId?: string } | { status: "deferred"; entityId: string; retryAt: Date };

// A worker killed mid-send leaves the row leased, and BullMQ re-runs the job
// before the lease ends. Run it again once the lease ends instead of dropping it.
function retryAfterLease(leaseEndsAt: Date | null, entityId: string): JobResult {
  return leaseEndsAt ? { status: "deferred", entityId, retryAt: leaseEndsAt } : { status: "skipped", entityId };
}

type ProviderFailure = { transient: boolean; status: number | null; reason: string };
type ProviderCheckout = { checkoutId: string; checkoutUrl: string };

/**
 * Reads what the provider said, with no customer data: an outage may be tried
 * again, while a refusal waits for someone to change the request.
 */
function providerFailure(error: unknown): ProviderFailure {
  if (error instanceof PolarRequestError) {
    return {
      transient: error.transient,
      status: error.status,
      reason: error.transient ? "provider_unavailable" : "provider_rejected",
    };
  }
  // Not the provider refusing: a bookkeeping failure is retried by the queue,
  // and the same request id keeps Polar's idempotency key.
  throw error;
}

function providerFailureReason(failure: ProviderFailure): string {
  return failure.status === null ? failure.reason : `${failure.reason}:${failure.status}`;
}

/** The wait before retrying a provider call that first failed this long ago. */
function providerRetryAt(elapsedMs: number): Date {
  return new Date(Date.now() + providerRetryDelayMs(elapsedMs));
}


/**
 * A checkout's progress: when Polar defers it and when it opens. The log holds
 * no customer data, and console.info keeps it in the container without a
 * second OTel record.
 */
function logCheckout(event: string, attributes: Record<string, string | number | boolean>): void {
  emitInfoLog("lobbystack-worker", event, attributes);
  console.info(JSON.stringify({ event, ...attributes }));
}

// Carriers price a text or call after it ends: Twilio usually within minutes,
// though it can take hours, and Telnyx once it writes the detail record. Check
// often for the first hour, then less often for the rest.
const CARRIER_PRICE_WAIT_MS = 6 * 60 * 60_000;
const CARRIER_PRICE_FAST_RETRY_WINDOW_MS = 60 * 60_000;
const CARRIER_PRICE_FAST_RETRY_MS = 2 * 60_000;
const CARRIER_PRICE_SLOW_RETRY_MS = 15 * 60_000;
// Twilio may leave a text it never sent unpriced.
const UNSENT_SMS_STATUSES = new Set(["failed", "canceled"]);

/** When to ask the carrier for a price again, or undefined once the wait is over. */
function carrierPriceRetryAt(execution: JobExecution): Date | undefined {
  const elapsedMs = Date.now() - (execution.queuedAtMs ?? 0);
  if (elapsedMs >= CARRIER_PRICE_WAIT_MS) return undefined;
  return new Date(Date.now() + (elapsedMs < CARRIER_PRICE_FAST_RETRY_WINDOW_MS ? CARRIER_PRICE_FAST_RETRY_MS : CARRIER_PRICE_SLOW_RETRY_MS));
}

type CarrierPriceCheck =
  | { kind: "usd" }
  | { kind: "wait"; retryAt: Date }
  | { kind: "missing"; reason: "never_priced" | "not_usd"; priceUnit?: string };

/** Whether a carrier's answer has a US-dollar cost, may still get one, or won't. */
function checkCarrierPrice(pricing: { providerPrice?: unknown; providerPriceUnit?: string; providerCostUsd?: number }, execution: JobExecution): CarrierPriceCheck {
  if (pricing.providerCostUsd !== undefined) return { kind: "usd" };
  // A price in another currency won't turn into US dollars, so waiting won't help.
  if (pricing.providerPrice !== undefined) return { kind: "missing", reason: "not_usd", ...(pricing.providerPriceUnit ? { priceUnit: pricing.providerPriceUnit } : {}) };
  // Not priced yet. Check again without spending an attempt.
  const retryAt = carrierPriceRetryAt(execution);
  return retryAt ? { kind: "wait", retryAt } : { kind: "missing", reason: "never_priced", ...(pricing.providerPriceUnit ? { priceUnit: pricing.providerPriceUnit } : {}) };
}

/**
 * A text or call whose price won't be recorded. A warning, not a failure, so it
 * raises no job alert. Carries carrier ids only, never the caller's details.
 */
function logPriceMissing(event: "sms.price_missing" | "call.price_missing", attributes: Record<string, string | undefined>): void {
  const record = Object.fromEntries(Object.entries(attributes).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== ""));
  emitWarnLog("lobbystack-worker", event, record);
  console.warn(JSON.stringify({ event, ...record }));
}

const BRAND_FAILURE_LOG_INTERVAL_MS = 60_000;
let lastBrandFailureLogAt = 0;

/**
 * The brand an email goes out under, read when it's sent. When the host's
 * saved branding can't be read, a host email still goes out under the brand
 * the environment sets, as pages do; an email under a business's or a
 * partner's brand waits for the database instead of going out under the wrong one.
 */
async function emailBrand(domain: DomainContext, reference: EmailBrandReference) {
  try {
    return await brandForEmail(domain, reference);
  } catch (error) {
    if (reference.kind !== "host") throw error;
    const now = Date.now();
    if (now - lastBrandFailureLogAt >= BRAND_FAILURE_LOG_INTERVAL_MS) {
      lastBrandFailureLogAt = now;
      console.warn("[worker] Sending under the environment's branding: the saved branding could not be read.", error instanceof Error ? error.message : error);
    }
    return hostBrandFromEnvironment();
  }
}

function businessIdOrThrow(job: JobEnvelope): string {
  if (!job.businessId) {
    throw new Error(`Job ${job.type} requires a business context.`);
  }
  return job.businessId;
}

type JobWorkflowScope = "business" | "global";

function jobWorkflowScope(job: JobEnvelope): JobWorkflowScope {
  return job.businessId ? "business" : "global";
}

function productEventRetentionContinuation(job: JobEnvelope): ProductEventRetentionContinuation | undefined {
  if (job.payload.productEventRetentionContinuation !== true) return undefined;
  const before = typeof job.payload.retentionBefore === "string" ? new Date(job.payload.retentionBefore) : new Date(Number.NaN);
  const chainId = typeof job.payload.retentionChainId === "string" ? job.payload.retentionChainId : "";
  const sequence = typeof job.payload.retentionSequence === "number" ? job.payload.retentionSequence : Number.NaN;
  if (Number.isNaN(before.getTime()) || !/^[a-f0-9]{32}$/.test(chainId) || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error("Invalid product event retention continuation payload.");
  }
  return { before, chainId, sequence };
}

/**
 * Emits workflow lifecycle telemetry for a single job dispatch.
 *
 * The durable product-event sink (`recordProductEvent`) is business-scoped: it
 * runs inside `withBusinessTransaction` and reads the business row for the
 * deployment mode, and `product_events` is protected by RLS. It cannot persist
 * a row with a null `business_id`, so global jobs (for example
 * `affiliate.generatePayoutRun` or `prospectDemo.expire`) are deliberately not
 * emitted here. Persisting global workflow events requires a global-safe
 * durable sink or migration, which is out of scope for this phase; the scope is
 * carried in the signature so a global sink can be wired later without changing
 * call sites.
 */
async function recordWorkflowEvent(
  dependencies: WorkerDependencies,
  job: JobEnvelope,
  name: "workflow.started" | "workflow.failed",
  scope: JobWorkflowScope,
): Promise<void> {
  if (scope !== "business" || !job.businessId) return;
  // Recurring maintenance jobs run for every tenant, often every minute, even
  // when there is no work. Persist failures, but do not turn every scheduler
  // tick or retention continuation into another durable product event. Delayed
  // event-driven jobs remain observable because `scheduled` is not used here.
  if (name === "workflow.started" && (job.recurring === true || job.payload.productEventRetentionContinuation === true)) return;
  try {
    await recordProductEvent(dependencies.domain, {
      name,
      businessId: job.businessId,
      distinctId: getPostHogDistinctIdForBusinessSystem(job.businessId),
      actorType: "worker",
      properties: { workflowName: job.type, scope },
    });
  } catch {
    // Workflow telemetry is best-effort and must never change job execution.
  }
}

/**
 * Records that a number waitlist email went out, with its country and never
 * the address. The email is gone by then, so a failure here only logs: a
 * retry would send it again.
 */
async function recordNumberWaitlistEmailed(dependencies: WorkerDependencies, businessId: string, countryCode: string): Promise<void> {
  try {
    await recordProductEvent(dependencies.domain, {
      name: "onboarding.number_waitlist_emailed",
      businessId,
      distinctId: getPostHogDistinctIdForBusinessSystem(businessId),
      actorType: "worker",
      properties: { countryCode },
    });
  } catch (error) {
    console.warn(JSON.stringify({ event: "telemetry.record_failed", name: "onboarding.number_waitlist_emailed", error: error instanceof Error ? error.message : String(error) }));
  }
}

async function recordBillingUsageSyncFailed(
  dependencies: WorkerDependencies,
  input: { businessId: string; provider?: "polar" | "stripe" },
): Promise<void> {
  try {
    await recordProductEvent(dependencies.domain, {
      name: "ops.billing.usage_sync_failed",
      businessId: input.businessId,
      distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
      actorType: "worker",
      // Polar for what the host bills, Stripe for a business's overage on its partner's account.
      properties: { provider: input.provider ?? "polar" },
    });
  } catch {
    // Billing sync telemetry is best-effort and must not mask the provider error.
  }
}

/**
 * Sends Polar the overage one usage event put past its partner's pool, priced
 * at the tier's rate when the event was recorded: a meter event whose
 * quantity is that price in US cents, under the partner's customer. Polar
 * charges each event once, by its id. Usage within the pool, and usage past
 * it while the partner paid for no overage, sends nothing.
 */
async function syncPoolOverage(
  dependencies: WorkerDependencies,
  event: NonNullable<Awaited<ReturnType<typeof loadPoolUsageEvent>>>,
  polar: NonNullable<WorkerDependencies["polar"]>,
): Promise<JobResult> {
  if (event.syncStatus === "synced") return { status: "completed", entityId: event.id };
  if (event.syncStatus !== "pending" || !event.isFinal || event.overageCents <= 0 || !event.customerId) return { status: "skipped", entityId: event.id };
  if (event.usageKind !== "voice_seconds" && event.usageKind !== "chat_ai_tokens") return { status: "skipped", entityId: event.id };
  try {
    await polar.recordUsage({
      eventName: event.usageKind === "voice_seconds" ? billingMeterEventNames.partnerPoolVoiceOverage : billingMeterEventNames.partnerPoolChatOverage,
      externalCustomerId: partnerBillingKey(event.partnerId),
      quantity: event.overageCents,
      timestamp: event.createdAt.toISOString(),
      idempotencyKey: `partner-pool:${event.id}`,
      businessId: event.businessId,
      usageKind: event.usageKind,
    });
  } catch (error) {
    await recordBillingUsageSyncFailed(dependencies, { businessId: event.businessId });
    throw error;
  }
  await markBillingUsageSynced(dependencies.domain, { businessId: event.businessId, usageEventId: event.id });
  return { status: "completed", entityId: event.id };
}

/**
 * Sends Polar what a usage event owes the host: a direct business's billable
 * usage on Starter or Pro, or for usage on a partner's pool, only what it put
 * past the pool, to the partner's Polar customer.
 */
async function syncPolarUsage(
  dependencies: WorkerDependencies,
  polar: NonNullable<WorkerDependencies["polar"]>,
  input: { businessId: string; usageEventId: string },
): Promise<JobResult> {
  const pooled = await loadPoolUsageEvent(dependencies.domain, input);
  if (pooled) return await syncPoolOverage(dependencies, pooled, polar);
  const event = await loadBillingUsageEvent(dependencies.domain, input);
  if (!event) return { status: "skipped", entityId: input.usageEventId };
  if (event.syncStatus === "synced" || event.syncStatus === "succeeded") return { status: "completed", entityId: event.id };
  if (event.syncStatus === "skipped" || !event.customerId || !event.isFinal) return { status: "skipped", entityId: event.id };
  if (event.plan !== "starter" && event.plan !== "pro") return { status: "skipped", entityId: event.id };
  const knownUsageKinds: BillingUsageKind[] = ["voice_seconds", "alert_sms_segments", "outbound_call_attempts"];
  const usageKind = knownUsageKinds.includes(event.usageKind as BillingUsageKind) ? event.usageKind as BillingUsageKind : undefined;
  if (!usageKind) return { status: "skipped", entityId: event.id };
  const quantity = event.billableQuantity ?? event.quantity;
  const metered = getPolarMeteredUsagePayload(usageKind, quantity);
  try {
    await polar.recordUsage({
      eventName: metered.eventName,
      externalCustomerId: event.billingKey,
      quantity: metered.quantity,
      timestamp: event.createdAt.toISOString(),
      idempotencyKey: event.sourceKey,
      businessId: event.businessId,
      usageKind,
    });
  } catch (error) {
    // `ops.billing.usage_sync_recovered` is intentionally not emitted here.
    // `billing_usage_events.sync_status` only models pending/skipped/synced
    // (plus a legacy "succeeded" read), and `markBillingUsageSynced`
    // transitions only from "pending", so there is no durable failure state
    // to recover from. Emitting a recovery event would require a persisted
    // failed marker (schema/state change), which is out of scope for this
    // phase and must not be fabricated.
    await recordBillingUsageSyncFailed(dependencies, { businessId: event.businessId });
    throw error;
  }
  await markBillingUsageSynced(dependencies.domain, { businessId: event.businessId, usageEventId: event.id });
  return { status: "completed", entityId: event.id };
}

/**
 * Sends a partner's Stripe what a usage event of one of its businesses on a
 * package put past the business's allowance, as a meter event on the
 * partner's account. Null when the deployment has no Stripe Connect or the
 * event has no such overage, so the Polar sync decides the job's result.
 */
async function syncStripeOverage(dependencies: WorkerDependencies, input: { businessId: string; usageEventId: string }): Promise<JobResult | null> {
  if (!dependencies.domain.stripeConnect) return null;
  let outcome: Awaited<ReturnType<typeof syncBusinessOverage>>;
  try {
    outcome = await syncBusinessOverage(dependencies.domain, input);
  } catch (error) {
    await recordBillingUsageSyncFailed(dependencies, { businessId: input.businessId, provider: "stripe" });
    throw error;
  }
  if (outcome === "none") return null;
  return { status: outcome === "synced" ? "completed" : "skipped", entityId: input.usageEventId };
}

/**
 * One carrier's reconciliation in the server log: its counts, the rows it
 * left as they were though the carrier didn't list them, and the carrier's
 * error when it skipped. Row ids only, never a number.
 */
function logCarrierReconciliation(run: CarrierReconciliation): void {
  const { unchanged, error, ...counts } = run;
  const line = JSON.stringify({ event: "ops.carrier_reconciliation", ...counts, ...(unchanged.length ? { unchanged } : {}), ...(error ? { error } : {}) });
  if (run.skipped === "account_unconfirmed" || run.skipped === "list_failed" || run.skipped === "count_mismatch" || run.skipped === "no_overlap" || unchanged.length) console.warn(line);
  else console.info(line);
}

/**
 * Logs one carrier's reconciliation and sends ops.carrier_numbers_reconciled
 * with its counts. The run belongs to no business, so the event goes straight
 * to product analytics instead of a business's product_events; a failed send
 * is logged and leaves the job as it was.
 */
async function reportCarrierReconciliation(dependencies: WorkerDependencies, run: CarrierReconciliation): Promise<void> {
  logCarrierReconciliation(run);
  if (!dependencies.productAnalytics) return;
  const deploymentMode = parseDeploymentMode(process.env.DEPLOYMENT_MODE) ?? "development";
  const properties = redactTelemetryProperties({ deploymentMode, carrier: run.carrier, skippedReason: run.skipped ?? "none", listed: run.listed, held: run.held, markedMissing: run.markedMissing, reportedNotChanged: run.reportedNotChanged });
  const validation = validateTelemetryEvent({ name: "ops.carrier_numbers_reconciled", deploymentMode, properties });
  if (!validation.ok) console.error("telemetry.validation_failed", { event: "ops.carrier_numbers_reconciled", missing: validation.missing });
  try {
    await dependencies.productAnalytics.capture([{ event: "ops.carrier_numbers_reconciled", distinctId: getPostHogDistinctIdForDeploymentSystem(), properties, timestamp: new Date().toISOString() }]);
  } catch (error) {
    console.warn(JSON.stringify({ event: "ops.carrier_reconciliation.telemetry_failed", carrier: run.carrier, error: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * Emits a durable outbox backlog sample for one tenant. `recordProductEvent`
 * injects `deploymentMode`; `backlogBucket` comes from the tenant-scoped count.
 * Backlog telemetry is best-effort and must never change job execution.
 */
async function recordOutboxBacklogSample(
  dependencies: WorkerDependencies,
  input: { businessId: string; backlog: number },
): Promise<void> {
  try {
    await recordProductEvent(dependencies.domain, {
      name: "ops.outbox.backlog_sample",
      businessId: input.businessId,
      distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
      actorType: "worker",
      properties: { backlogBucket: bucketOutboxBacklog(input.backlog) },
    });
  } catch {
    // Outbox backlog telemetry is best-effort and must not mask job failures.
  }
}

// The templates an email job may name. A worker before the notices doesn't
// route email.sendNotice, so only that job sends them. Anything else goes out
// as a plain alert.
const EMAIL_SEND_TEMPLATES = ["existing_account", "account_setup", "verify_email", "password_reset", "passkey_added", "invitation", "operator_alert", "feedback_submission", "welcome", "plan_reminder", "number_waitlist", "partner_pool_alert", "business_allowance_alert", "partner_business_allowance_alert", "conversations_alert"] as const;
const EMAIL_NOTICE_TEMPLATES = ["business_released", "business_deleted"] as const;
type QueuedEmailTemplate = (typeof EMAIL_SEND_TEMPLATES)[number] | (typeof EMAIL_NOTICE_TEMPLATES)[number];

function isQueuedEmailTemplate(template: unknown, jobType: string): template is QueuedEmailTemplate {
  return (EMAIL_SEND_TEMPLATES as readonly unknown[]).includes(template) || (jobType === "email.sendNotice" && (EMAIL_NOTICE_TEMPLATES as readonly unknown[]).includes(template));
}

export async function handleJob(job: JobEnvelope, dependencies: WorkerDependencies, execution: JobExecution = {}): Promise<JobResult> {
  const scope = jobWorkflowScope(job);
  await recordWorkflowEvent(dependencies, job, "workflow.started", scope);
  try {
    return await dispatchJob(job, dependencies, execution);
  } catch (error) {
    await recordWorkflowEvent(dependencies, job, "workflow.failed", scope);
    throw error;
  }
}

async function dispatchJob(job: JobEnvelope, dependencies: WorkerDependencies, execution: JobExecution = {}): Promise<JobResult> {
  const businessId = job.businessId;
  switch (job.type) {
    case "phoneVerification.sendCode":
      // Texts the code an operator requested to verify the phone for SMS alerts.
      return await deliverOutbound(dependencies.domain, dependencies, { kind: "verificationCode", businessId: businessIdOrThrow(job), attemptId: String(job.payload.attemptId ?? ""), locale: String(job.payload.locale ?? "") }, execution);
    case "snapshot.refresh":
      return { status: "completed", entityId: await refreshBusinessSnapshot(dependencies.domain, { businessId: businessIdOrThrow(job) }) };
    // Writes the business profile. The topic keeps the summary's name, so jobs queued before the profile still run.
    case "business.generateSummary": {
      const businessId = businessIdOrThrow(job);
      const operatorAsked = job.payload.reason === "operator_regenerate";
      try {
        const { result, outcome } = await generateBusinessProfile(dependencies, { businessId, force: job.payload.force === true });
        if (operatorAsked) await finishBusinessProfileRegenerate(dependencies.domain, { businessId, outcome });
        return result;
      } catch (error) {
        if (operatorAsked) await finishBusinessProfileRegenerate(dependencies.domain, { businessId, outcome: "failed" }).catch(() => undefined);
        throw error;
      }
    }
    case "business.extractHours":
      return await extractBusinessHours(dependencies, { businessId: businessIdOrThrow(job) });
    case "knowledge.extractDocument": {
      const businessId = businessIdOrThrow(job);
      const documentId = String(job.payload.documentId);
      const source = await loadKnowledgeSource(dependencies.domain.db, { businessId, documentId });
      if (!source || !dependencies.storage) return { status: "skipped", entityId: documentId };
      let body: Uint8Array;
      try {
        body = await dependencies.storage.getObject({ key: source.objectKey });
      } catch (error) {
        await markKnowledgeDocumentFailed(dependencies.domain, { businessId, documentId });
        throw error;
      }
      let text: string;
      try {
        const extractionStartedAt = performance.now();
        text = await extractDocumentTextInThread({ body, contentType: source.contentType }, recordOcr);
        extractionDuration.record(performance.now() - extractionStartedAt, { content_type: source.contentType.split(";", 1)[0] ?? "unknown" });
      } catch (error) {
        if (execution.isFinalAttempt !== false) await markKnowledgeDocumentFailed(dependencies.domain, { businessId, documentId, error: "We couldn't read the text in this document." });
        throw error;
      }
      const result = await indexKnowledgeText(dependencies, { businessId, documentId, text });
      return { status: "completed", entityId: `${documentId}:${result.chunkCount}` };
    }
    case "knowledge.crawlWebsite": {
      const url = String(job.payload.url ?? job.payload.websiteUrl ?? "").trim();
      const documentId = typeof job.payload.documentId === "string" ? job.payload.documentId : undefined;
      const websiteIngestionJobId = typeof job.payload.websiteIngestionJobId === "string" ? job.payload.websiteIngestionJobId : undefined;
      const source = documentId ? await withBusinessTransaction(dependencies.domain.db, { businessId: businessIdOrThrow(job), actorType: "worker" }, async (tx) => (await tx.select({ revision: knowledgeDocuments.revision, status: knowledgeDocuments.status }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, documentId), eq(knowledgeDocuments.businessId, businessIdOrThrow(job)))).limit(1))[0]) : undefined;
      if (documentId && (!source || source.status !== "processing" || (typeof job.payload.revision === "number" && source.revision !== job.payload.revision))) return { status: "skipped", entityId: documentId };
      const importGuard = documentId && source ? { documentId, revision: source.revision } : undefined;
      // The weekly read: a failure leaves the website as it was, and a success tells the bell nothing.
      const refresh = job.payload.refresh === true && importGuard !== undefined;
      const failImport = async (error: string) => {
        if (!documentId) return;
        if (refresh) await endFailedWebsiteRefresh(dependencies.domain, { businessId: businessIdOrThrow(job), documentId, expectedRevision: importGuard.revision, error });
        else await markKnowledgeDocumentFailed(dependencies.domain, { businessId: businessIdOrThrow(job), documentId, ...(source ? { expectedRevision: source.revision } : {}), error, websiteImport: { url } });
      };

      if (!url || !dependencies.crawler) {
        await failImport("Website crawling is not configured.");
        // A demo's crawl that can't run here is unavailable rather than failed, so the demo can still publish without website knowledge.
        if (websiteIngestionJobId && !documentId) await updateWebsiteIngestion(dependencies.domain.db, { businessId: businessIdOrThrow(job), websiteIngestionJobId, status: url ? "unavailable" : "failed", error: url ? "Website crawling is not configured." : "The website address is missing." });
        return { status: "skipped", entityId: String(job.payload.jobId ?? "") };
      }
      // expectedCount is left as it is when it's undefined.
      const progress = async (status: string, importedCount = 0, indexedCount = 0, expectedCount?: number | null) => {
        if (!websiteIngestionJobId) return true;
        return await withBusinessTransaction(dependencies.domain.db, { businessId: businessIdOrThrow(job), actorType: "worker" }, async tx => {
          if (importGuard) {
            const current = (await tx.select({ revision: knowledgeDocuments.revision, status: knowledgeDocuments.status }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, importGuard.documentId), eq(knowledgeDocuments.businessId, businessIdOrThrow(job)))).limit(1).for("update"))[0];
            if (!current || current.revision !== importGuard.revision || current.status !== "processing") return false;
          }
          const changed = await tx.update(websiteIngestionJobs).set({ status, importedCount, indexedCount, ...(expectedCount !== undefined ? { expectedCount } : {}), updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.id, websiteIngestionJobId), eq(websiteIngestionJobs.businessId, businessIdOrThrow(job)), ne(websiteIngestionJobs.status, "cancelled"), ne(websiteIngestionJobs.status, "completed"))).returning({ id: websiteIngestionJobs.id });
          return changed.length > 0;
        });
      };
      if (!await progress("crawling", 0, 0, null)) return { status: "skipped", entityId: documentId ?? websiteIngestionJobId ?? "" };
      // The dashboard watches the pages come in while the provider reads the site.
      const crawlProgress = throttledCrawlProgress(({ fetched, total }) => progress("crawling", fetched, 0, total));
      // The weekly read sends only new and changed pages to the crawling provider.
      if (refresh && importGuard && websiteIngestionJobId && dependencies.crawler.listPages && dependencies.crawler.scrapePages && dependencies.pageFetcher) {
        return await refreshWebsite(dependencies, { businessId: businessIdOrThrow(job), documentId: importGuard.documentId, revision: importGuard.revision, websiteIngestionJobId, url, ...(typeof job.payload.limit === "number" ? { limit: job.payload.limit } : {}), progress: crawlProgress });
      }
      let pages: Array<{ url: string; title?: string; markdown?: string; language?: string }>;
      try {
        const locale = await websiteCrawlLocale(dependencies.domain, { businessId: businessIdOrThrow(job) });
        // Pages someone deleted from the website stay out of it.
        const exclude = importGuard ? await websiteExcludedPageUrls(dependencies.domain, { businessId: businessIdOrThrow(job), documentId: importGuard.documentId }) : [];
        pages = withoutPages(await dependencies.crawler.crawl({ url, locale, ...(typeof job.payload.limit === "number" ? { limit: job.payload.limit } : {}), ...(exclude.length ? { exclude } : {}), onProgress: crawlProgress.report }), exclude);
      } catch (error) {
        await crawlProgress.settle();
        // An account out of credits stays out for a while: retrying would only fail again.
        if ((error as { outOfCredits?: unknown }).outOfCredits === true) {
          await failImport("Website crawling is out of credits.");
          if (websiteIngestionJobId && !documentId) await updateWebsiteIngestion(dependencies.domain.db, { businessId: businessIdOrThrow(job), websiteIngestionJobId, status: "failed", error: "Website crawling is out of credits." });
          return { status: "skipped", entityId: documentId ?? websiteIngestionJobId ?? url };
        }
        // An address with no website behind it: another try finds nothing
        // either, so the import fails now and the customer checks the address.
        if (websiteNotFound(error)) {
          await failImport(WEBSITE_NOT_FOUND_ERROR);
          if (websiteIngestionJobId && !documentId) await updateWebsiteIngestion(dependencies.domain.db, { businessId: businessIdOrThrow(job), websiteIngestionJobId, status: "failed", error: WEBSITE_NOT_FOUND_ERROR });
          return { status: "completed", entityId: documentId ?? websiteIngestionJobId ?? url };
        }
        // A rate limit or an outage at the crawling provider: try the crawl
        // again later without spending an attempt, the way checkouts wait out Polar.
        const { transient, retryAfterMs } = error as { transient?: unknown; retryAfterMs?: unknown };
        const elapsed = Date.now() - (execution.queuedAtMs ?? Date.now());
        if (transient === true && elapsed < PROVIDER_RETRY_WINDOW_MS) {
          const wait = Math.max(providerRetryDelayMs(elapsed), typeof retryAfterMs === "number" ? retryAfterMs : 0);
          return { status: "deferred", entityId: documentId ?? websiteIngestionJobId ?? url, retryAt: new Date(Date.now() + wait) };
        }
        if (execution.isFinalAttempt !== false) {
          await failImport("Website crawling failed.");
          if (websiteIngestionJobId && !documentId) await updateWebsiteIngestion(dependencies.domain.db, { businessId: businessIdOrThrow(job), websiteIngestionJobId, status: "failed", error: "Website crawling failed." });
        }
        throw error;
      }
      // A cancelled or replaced read stops here, before any page is indexed.
      if (!await crawlProgress.settle()) return { status: "skipped", entityId: documentId ?? websiteIngestionJobId ?? "" };
      let indexedChunks = 0;
      let indexedPages = 0;
      let failedPages = 0;
      // A weekly refresh tells the bell what changed: pages read again, pages new to the site, and pages that left it.
      const knownPages = refresh ? await websitePageUrls(dependencies.domain, { businessId: businessIdOrThrow(job), documentId: importGuard.documentId }) : null;
      const changes = { updated: 0, added: 0, removed: 0 };
      let pageError: unknown;
      if (!await progress("indexing", pages.length)) return { status: "skipped", entityId: documentId ?? websiteIngestionJobId ?? "" };
      for (const page of pages) {
        try {
          const indexed = await indexWebsitePage(dependencies, businessIdOrThrow(job), page, importGuard);
          indexedChunks += indexed.chunkCount;
          indexedPages += 1;
          if (knownPages && indexed.chunkCount > 0 && !indexed.reused) {
            if (knownPages.has(websitePageUrl(page.url) ?? page.url)) changes.updated += 1;
            else changes.added += 1;
          }
        } catch (error) {
          // Skip the page: a job retry would pay for the whole crawl and every embedding again.
          failedPages += 1;
          pageError = error;
          // Only the name: provider errors can echo page text.
          console.error(`[knowledge] ${documentId ?? websiteIngestionJobId} page failed`, error instanceof Error ? error.name : "unknown");
        }
        if (!await progress("indexing", pages.length, indexedPages)) return { status: "skipped", entityId: documentId ?? websiteIngestionJobId ?? "" };
      }
      // Nothing indexed and pages failing points at an outage, such as the embedding provider's, so the job tries again.
      if (indexedChunks === 0 && failedPages && execution.isFinalAttempt === false) throw pageError;
      if (indexedChunks === 0 && documentId) {
        await failImport(failedPages ? "We couldn't index any page of this website." : "Website crawl returned no readable content.");
      }
      if (indexedChunks > 0) {
        await withBusinessTransaction(dependencies.domain.db, { businessId: businessIdOrThrow(job), actorType: "worker" }, async tx => {
          if (importGuard) {
            const changed = await tx.update(knowledgeDocuments).set({ status: "indexed", processingProgress: 100, revision: importGuard.revision + 1, updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, importGuard.documentId), eq(knowledgeDocuments.businessId, businessIdOrThrow(job)), eq(knowledgeDocuments.status, "processing"), eq(knowledgeDocuments.revision, importGuard.revision))).returning({ id: knowledgeDocuments.id });
            if (!changed.length) return;
            // The read replaces the website's pages: the ones it didn't select, or that left the site, go.
            changes.removed = await replaceWebsitePagesInTransaction(tx, { businessId: businessIdOrThrow(job), documentId: importGuard.documentId, selectedUrls: pages.map((page) => page.url) });
          }
          if (websiteIngestionJobId) {
            // Onboarding skips the language question for a site, so its pages answer it.
            const siteLanguage = detectSiteLanguage(pages);
            if (siteLanguage) await applySiteLanguageInTransaction(tx, { businessId: businessIdOrThrow(job), locale: siteLanguage });
            await tx.update(websiteIngestionJobs).set({ status: "completed", importedCount: pages.length, indexedCount: indexedPages, errorCount: failedPages, lastError: failedPages ? `We couldn't index ${failedPages} of ${pages.length} pages.` : null, updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.id, websiteIngestionJobId), eq(websiteIngestionJobs.businessId, businessIdOrThrow(job)), ne(websiteIngestionJobs.status, "cancelled")));
            await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId: businessIdOrThrow(job), aggregateType: "website_ingestion_job", aggregateId: websiteIngestionJobId, dedupeKey: `website-ingestion:${websiteIngestionJobId}:snapshot:${source?.revision ?? 0}`, payload: { businessId: businessIdOrThrow(job), reason: "website_ingestion_completed" } });
            await enqueueKnowledgeDerivedRefresh(tx, { businessId: businessIdOrThrow(job), reason: "website_ingestion_completed" });
            // A dashboard import tells the bell how many pages it read. Onboarding's and a demo's have no document.
            if (importGuard && !refresh) await postWebsiteImportFinishedInTransaction(tx, { businessId: businessIdOrThrow(job), documentId: importGuard.documentId, websiteIngestionJobId, revision: importGuard.revision, url, pages: indexedPages });
            if (importGuard && refresh) await postWebsiteRefreshedInTransaction(tx, { businessId: businessIdOrThrow(job), documentId: importGuard.documentId, revision: importGuard.revision, url, ...changes });
          }
        });
      } else if (websiteIngestionJobId && !documentId) {
        await updateWebsiteIngestion(dependencies.domain.db, { businessId: businessIdOrThrow(job), websiteIngestionJobId, status: "failed", error: "Website crawl returned no readable content." });
      }
      // What each page looks like now, so its first weekly refresh can tell whether it changed.
      if (indexedChunks > 0 && importGuard) await recordReadPageSignals(dependencies, businessIdOrThrow(job), pages.map((page) => page.url));
      return { status: "completed", entityId: `${String(job.payload.jobId ?? job.jobId)}:${indexedChunks}` };
    }
    case "knowledge.refreshWebsites": {
      const businessId = businessIdOrThrow(job);
      const queued = await queueDueWebsiteRefreshes(dependencies.domain, { businessId });
      return { status: "completed", entityId: `${businessId}:${queued.length}` };
    }
    case "knowledge.reembedBusiness": {
      const businessId = businessIdOrThrow(job);
      const embeddingProvider = dependencies.embeddings;
      const embeddingFingerprint = embeddingProvider?.embeddingFingerprint;
      if (!embeddingProvider || !embeddingFingerprint) return { status: "skipped", entityId: businessId };
      if (typeof job.payload.fingerprint === "string" && job.payload.fingerprint !== embeddingFingerprint) return { status: "skipped", entityId: businessId };
      const batchSize = 64;
      let reembedded = 0;
      while (true) {
        const rows = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) =>
          await tx.select({ id: knowledgeChunks.id, documentId: knowledgeChunks.documentId, sequence: knowledgeChunks.sequence, content: knowledgeChunks.content })
            .from(knowledgeChunks)
            .where(and(eq(knowledgeChunks.businessId, businessId), or(isNull(knowledgeChunks.embeddingFingerprint), ne(knowledgeChunks.embeddingFingerprint, embeddingFingerprint), isNull(knowledgeChunks.embedding), eq(knowledgeChunks.embeddingStatus, "pending"), eq(knowledgeChunks.embeddingStatus, "failed"))))
            .limit(batchSize),
        );
        if (rows.length === 0) break;
        const rowIds = rows.map((row) => row.id);
        const documentIds = [...new Set(rows.map((row) => row.documentId))];
        const writeBatch = <T>(write: (tx: DatabaseTransaction) => Promise<T>) =>
          withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
            // Serialize sequence shifts and document replacement before locking any chunks.
            await tx.select({ id: knowledgeDocuments.id }).from(knowledgeDocuments)
              .where(and(eq(knowledgeDocuments.businessId, businessId), inArray(knowledgeDocuments.id, documentIds)))
              .orderBy(knowledgeDocuments.id).for("no key update");
            return await write(tx);
          });
        // Process higher sequences first so inserting split parts can't shift any remaining row.
        rows.sort((a, b) => b.sequence - a.sequence);
        // A chunk stored by an older pipeline can exceed the provider's input
        // limit. Embed each split part, then store the parts as their own rows.
        const splitChunks = rows.map((row) => ({ row, contents: embeddingInputsForChunk(row.content) }));
        const inputs = splitChunks.flatMap(({ contents }) => contents);
        let embeddings: number[][];
        try {
          await writeBatch(async (tx) => {
            await tx.update(knowledgeChunks).set({ embeddingStatus: "pending", embeddingError: null, updatedAt: new Date() }).where(and(eq(knowledgeChunks.businessId, businessId), inArray(knowledgeChunks.id, rowIds)));
          });
          embeddings = await embedKnowledgeChunks(dependencies.domain, embeddingProvider, businessId, inputs);
        } catch (error) {
          await writeBatch(async (tx) => {
            await tx.update(knowledgeChunks).set({ embeddingStatus: "failed", embeddingError: error instanceof Error ? error.message.slice(0, 1000) : "Embedding failed.", updatedAt: new Date() }).where(and(eq(knowledgeChunks.businessId, businessId), inArray(knowledgeChunks.id, rowIds)));
          });
          throw error;
        }
        reembedded += await writeBatch(async (tx) => {
          let written = 0;
          let embeddingIndex = 0;
          for (const { row, contents } of splitChunks) {
            const [first, ...rest] = contents;
            const [embedding, ...partEmbeddings] = embeddings.slice(embeddingIndex, embeddingIndex + contents.length);
            embeddingIndex += contents.length;
            if (first === undefined || !embedding) throw new Error("Embedding provider returned an incompatible re-embedding vector.");
            // The conditional update locks and rechecks the source before any sequence changes.
            const [updated] = await tx.update(knowledgeChunks).set({
              ...(rest.length > 0 ? { content: first, contentHash: hashContent(first) } : {}),
              embedding,
              embeddingFingerprint,
              embeddingStatus: "completed",
              embeddingError: null,
              updatedAt: new Date(),
            }).where(and(
              eq(knowledgeChunks.id, row.id), eq(knowledgeChunks.businessId, businessId),
              eq(knowledgeChunks.sequence, row.sequence), eq(knowledgeChunks.content, row.content),
            )).returning({ id: knowledgeChunks.id });
            if (!updated) continue;
            if (rest.length > 0) {
              // The temporary offset keeps the unique (document, sequence) index satisfied.
              await tx.update(knowledgeChunks).set({ sequence: sql`${knowledgeChunks.sequence} + 1000000` }).where(and(eq(knowledgeChunks.businessId, businessId), eq(knowledgeChunks.documentId, row.documentId), gt(knowledgeChunks.sequence, row.sequence)));
              await tx.update(knowledgeChunks).set({ sequence: sql`${knowledgeChunks.sequence} - 1000000 + ${rest.length}` }).where(and(eq(knowledgeChunks.businessId, businessId), eq(knowledgeChunks.documentId, row.documentId), gte(knowledgeChunks.sequence, row.sequence + 1000000)));
            }
            let sequence = row.sequence + 1;
            for (const [index, content] of rest.entries()) {
              const partEmbedding = partEmbeddings[index];
              if (!partEmbedding) throw new Error("Embedding provider returned an incompatible re-embedding vector.");
              await tx.insert(knowledgeChunks).values({ businessId, documentId: row.documentId, sequence, content, contentHash: hashContent(content), embedding: partEmbedding, embeddingFingerprint, embeddingStatus: "completed", embeddingError: null });
              sequence += 1;
            }
            written += 1;
          }
          return written;
        });
      }
      reembedded += await embedKnowledgeEntries(dependencies.domain, embeddingProvider, businessId);
      return { status: reembedded > 0 ? "completed" : "skipped", entityId: `${businessId}:${reembedded}` };
    }
    case "calendar.syncAppointment":
      return await syncAppointmentCalendar(dependencies, { businessId: businessIdOrThrow(job), appointmentId: String(job.payload.appointmentId ?? "") });
    case "calendar.reconcileBusiness": {
      const businessId = businessIdOrThrow(job);
      // Every 15 minutes, with or without a calendar: requests about an appointment whose time has passed are done.
      await closePassedAppointmentRequests(dependencies.domain, { businessId });
      // A webhook delivery names the one connection whose bookings changed; every other trigger syncs the whole business.
      return await reconcileBusinessCalendar(dependencies, businessId, job.payload.scope === "connection" && typeof job.payload.connectionId === "string" ? job.payload.connectionId : undefined);
    }
    case "calendar.sweepRetired":
      // One sweep covers every business, including ones the scheduler no longer lists.
      return { status: "completed", entityId: `calendar-retired:${await forgetStaleRetiredCalendarTokens(dependencies.domain)}` };
    case "calendar.retireWebhook": {
      const cancel = Array.isArray(job.payload.cancel) ? job.payload.cancel.flatMap((item) => {
        const booking = item as { appointmentId?: unknown; calendarId?: unknown; eventId?: unknown };
        return typeof booking.appointmentId === "string" && typeof booking.calendarId === "string" && typeof booking.eventId === "string" ? [{ appointmentId: booking.appointmentId, calendarId: booking.calendarId, eventId: booking.eventId }] : [];
      }) : [];
      return await retireCalendarWebhook(dependencies, { businessId: businessIdOrThrow(job), connectionId: String(job.payload.connectionId ?? ""), cancel });
    }
    case "calendar.deleteEvent":
      return await deleteReleasedCalendarEvent(dependencies, { businessId: businessIdOrThrow(job), appointmentId: String(job.payload.appointmentId ?? ""), connectionId: String(job.payload.connectionId ?? ""), calendarId: String(job.payload.calendarId ?? ""), eventId: String(job.payload.eventId ?? "") });
    case "email.send":
    case "email.sendNotice":
      if (!dependencies.email) {
        if (["verify_email", "password_reset", "passkey_added", "existing_account", "account_setup"].includes(String(job.payload.template))) {
          throw new Error("Authentication email delivery requires SMTP configuration.");
        }
        return { status: "skipped" };
      }
      {
        const queued = job.payload.template;
        const template = isQueuedEmailTemplate(queued, job.type) ? queued : "operator_alert";
        const variables = typeof job.payload.variables === "object" && job.payload.variables !== null
          ? Object.fromEntries(Object.entries(job.payload.variables).map(([key, value]) => [key, String(value)]))
          : { message: String(job.payload.message ?? ""), url: String(job.payload.url ?? "") };
        const feedbackSubmissionId = typeof job.payload.feedbackSubmissionId === "string" ? job.payload.feedbackSubmissionId : undefined;
        // A founder's check-in queued before it was removed sends nothing, rather than going out as an alert.
        if (job.payload.template === "onboarding_followup") return { status: "skipped", ...(businessId ? { entityId: businessId } : {}) };
        // The host's own emails, such as the welcome email, never reach a partner's business, whenever they were queued.
        if (businessId && isHostOnlyEmailTemplate(template) && !await businessGetsHostEmails(dependencies.domain.db, businessId)) return { status: "skipped", entityId: businessId };
        const to = String(job.payload.to ?? job.payload.email ?? "");
        let unsubscribe: EmailUnsubscribeLinks | undefined;
        if (isMarketingEmailTemplate(template)) {
          // Checked as it goes out, so one queued before the person unsubscribed, or by the previous release, stays home too.
          // An address nobody has can't unsubscribe, so it gets none.
          const recipient = await marketingEmailRecipient(dependencies.domain.db, to);
          if (!recipient || recipient.unsubscribed) {
            console.info(JSON.stringify({ event: "email.skipped", template, reason: recipient ? "unsubscribed" : "no_recipient" }));
            return { status: "skipped", ...(businessId ? { entityId: businessId } : {}) };
          }
          unsubscribe = marketingUnsubscribeLinks(recipient.userId, variables.locale);
        }
        try {
          // An email queued before payloads carried a brand goes out under the host's.
          const reference = parseEmailBrandReference(job.payload.brand);
          // A business deleted after it queued this email has no one left to write to, and its brand went with it.
          // A pool alert only rode in the business's outbox: it's for the partner's owners and admins, who are still there.
          const about = reference.kind === "business" ? reference.businessId : template === "partner_pool_alert" ? null : businessId;
          if (about && !await businessExists(dependencies.domain.db, about)) return { status: "skipped", entityId: about };
          const brand = await emailBrand(dependencies.domain, reference);
          const sent = await dependencies.email.sendTemplate({
            template,
            to,
            // Without a subject of its own, the template writes one under the brand.
            ...(job.payload.subject === undefined || job.payload.subject === null ? {} : { subject: String(job.payload.subject) }),
            variables,
            brand,
            idempotencyKey: job.idempotencyKey,
            ...(unsubscribe ? { unsubscribe } : {}),
            ...emailSender(brand, {
              from: typeof job.payload.from === "string" ? job.payload.from : null,
              replyTo: typeof job.payload.replyTo === "string" ? job.payload.replyTo : null,
            }),
          });
          if (feedbackSubmissionId) await markFeedbackEmailSent(dependencies.domain, { feedbackSubmissionId, ...(businessId ? { businessId } : {}), providerMessageId: sent.messageId });
          if (template === "number_waitlist" && businessId) await recordNumberWaitlistEmailed(dependencies, businessId, variables.countryCode ?? "");
        } catch (error) {
          if (feedbackSubmissionId) await markFeedbackEmailFailed(dependencies.domain, { feedbackSubmissionId, ...(businessId ? { businessId } : {}), error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
          // An address the provider refuses for good, such as one on a reserved
          // test domain, fails on every attempt. Log it without the address and
          // finish, so it neither retries nor alerts.
          if (isSmtpRecipientRejection(error)) {
            const code = typeof (error as { responseCode?: unknown }).responseCode === "number" ? (error as { responseCode: number }).responseCode : null;
            console.warn(JSON.stringify({ event: "email.recipient_rejected", template, code }));
            return { status: "skipped", ...(businessId ? { entityId: businessId } : {}) };
          }
          // A 5xx SMTP response refuses this sender or message for good;
          // retrying it only fills the failed set. Report it and give up.
          if (isPermanentSmtpRejection(error)) {
            const code = typeof (error as { responseCode?: unknown }).responseCode === "number" ? (error as { responseCode: number }).responseCode : null;
            console.error(JSON.stringify({ event: "email.rejected", template, code }));
            throw new UnrecoverableError(`Email delivery rejected permanently: ${error instanceof Error ? error.message : String(error)}`);
          }
          throw error;
        }
      }
      return { status: "completed" };
    case "sms.send":
      return await deliverOutbound(dependencies.domain, dependencies, { kind: "message", businessId: businessIdOrThrow(job), messageId: String(job.payload.messageId ?? "") }, execution);
    case "sms.aiReply":
      return await replyToTextMessage(dependencies.domain, job, {}, execution);
    case "instagram.reply":
      return await replyToInstagramMessage(dependencies.domain, job);
    case "instagram.send":
      return await sendInstagramMessage(dependencies.domain, job, dependencies.instagram, execution);
    case "instagram.refreshToken":
      return await refreshInstagramToken(dependencies.domain, job, dependencies.instagram);
    // The code a website caller reads back before texts go to the number they gave.
    case "webCall.sendPhoneCode":
      return await deliverOutbound(dependencies.domain, dependencies, { kind: "webCallCode", businessId: businessIdOrThrow(job), checkId: String(job.payload.checkId ?? "") }, execution);
    case "appointment.sendChangeOtp":
      return await deliverOutbound(dependencies.domain, dependencies, { kind: "changeCode", businessId: businessIdOrThrow(job), verificationId: String(job.payload.verificationId ?? ""), code: String(job.payload.code ?? ""), to: String(job.payload.to ?? ""), from: String(job.payload.from ?? "") }, execution);
    case "sms.syncPrice": {
      const providerMessageId = String(job.payload.providerMessageId ?? "").trim();
      const providerStatus = String(job.payload.providerStatus ?? "").trim();
      const sms = dependencies.telephony?.forNumber(jobCarrier(job))?.sms;
      if (!sms || !providerMessageId || !isTerminalSmsStatus(providerStatus)) return { status: "skipped", entityId: providerMessageId };
      const fetched = await sms.getMessagePricing({ providerMessageId });
      let pricing = fetched;
      const check = checkCarrierPrice(fetched, execution);
      if (check.kind === "wait") return { status: "deferred", entityId: providerMessageId, retryAt: check.retryAt };
      if (check.kind === "missing") {
        if (check.reason === "not_usd" || !UNSENT_SMS_STATUSES.has(providerStatus.toLowerCase())) {
          logPriceMissing("sms.price_missing", { carrier: sms.carrier, providerMessageId, providerStatus, reason: check.reason, priceUnit: check.priceUnit });
          return { status: "skipped", entityId: providerMessageId };
        }
        // A text that never went out and was never priced cost nothing. Leave out its
        // segments so an alert text that failed isn't counted as usage.
        const { providerNumSegments: _segments, ...rest } = fetched;
        pricing = { ...rest, providerCostUsd: 0 };
      }
      const businessId = businessIdOrThrow(job);
      const notificationId = typeof job.payload.notificationId === "string" ? job.payload.notificationId : undefined;
      const operatorDeliveryId = typeof job.payload.operatorDeliveryId === "string" ? job.payload.operatorDeliveryId : undefined;
      const recorded = notificationId
        ? await updateNotificationDeliveryStatus(dependencies.domain, { businessId, notificationId, providerMessageId, providerStatus, carrier: sms.carrier, ...pricing })
        : operatorDeliveryId
          ? await updateOperatorNotificationDeliveryStatus(dependencies.domain, { businessId, deliveryId: operatorDeliveryId, providerMessageId, providerStatus, carrier: sms.carrier, ...pricing })
          : await recordSmsProviderPricing(dependencies.domain, { businessId, providerMessageId, ...pricing });
      return { status: recorded ? "completed" : "skipped", entityId: providerMessageId };
    }
    case "call.syncPrice": {
      const liveCallId = String(job.payload.callId ?? "").trim();
      if (liveCallId && !job.payload.providerCallId) {
        // A GPT-Live phone call: find the carrier's leg of it first.
        if (!dependencies.telephony) return { status: "skipped", entityId: liveCallId };
        const businessId = businessIdOrThrow(job);
        const call = await loadLiveCallForPricing(dependencies.domain, { businessId, callId: liveCallId });
        const callCost = call ? dependencies.telephony.forNumber(call.carrier)?.callCost : undefined;
        if (!call || !callCost?.findLiveCallCost) return { status: "skipped", entityId: liveCallId };
        const found = await callCost.findLiveCallCost({ near: call.startedAt, from: call.callerPhone, dialled: call.dialled });
        if (!found) {
          // The carrier may not list the call yet. Check again without spending an attempt.
          const retryAt = carrierPriceRetryAt(execution);
          if (retryAt) return { status: "deferred", entityId: liveCallId, retryAt };
          logPriceMissing("call.price_missing", { carrier: callCost.carrier, callId: liveCallId, reason: "no_carrier_call" });
          return { status: "skipped", entityId: liveCallId };
        }
        const { providerCallId, ...pricing } = found;
        const check = checkCarrierPrice(pricing, execution);
        if (check.kind === "wait") return { status: "deferred", entityId: liveCallId, retryAt: check.retryAt };
        if (check.kind === "missing") {
          logPriceMissing("call.price_missing", { carrier: callCost.carrier, callId: liveCallId, providerCallId, reason: check.reason, priceUnit: check.priceUnit });
          return { status: "skipped", entityId: liveCallId };
        }
        const recorded = await recordCallProviderPricing(dependencies.domain, { businessId, providerCallId, callId: liveCallId, ...pricing });
        return { status: recorded ? "completed" : "skipped", entityId: liveCallId };
      }
      // A call from the Twilio Media Streams path, which names its Twilio call.
      const providerCallId = String(job.payload.providerCallId ?? "").trim();
      const providerCallStatus = String(job.payload.providerCallStatus ?? "").trim();
      const callCost = dependencies.telephony?.forNumber("twilio")?.callCost;
      const getCallPricing = callCost?.getCallPricing;
      if (!callCost || !getCallPricing || !providerCallId || !isTerminalCallStatus(providerCallStatus)) return { status: "skipped", entityId: providerCallId };
      const pricing = await getCallPricing({ providerCallId });
      const check = checkCarrierPrice(pricing, execution);
      if (check.kind === "wait") return { status: "deferred", entityId: providerCallId, retryAt: check.retryAt };
      if (check.kind === "missing") {
        logPriceMissing("call.price_missing", { carrier: callCost.carrier, providerCallId, reason: check.reason, priceUnit: check.priceUnit });
        return { status: "skipped", entityId: providerCallId };
      }
      const recorded = await recordCallProviderPricing(dependencies.domain, { businessId: businessIdOrThrow(job), providerCallId, ...pricing });
      return { status: recorded ? "completed" : "skipped", entityId: providerCallId };
    }
    case "call.capTransfer": {
      // Ends a transferred call's carrier legs once they've run the cap.
      // Queued from recordLiveCallTransferResult; see docs/voice/runtime.md.
      const businessId = businessIdOrThrow(job);
      const callId = String(job.payload.callId ?? "").trim();
      if (!callId || !dependencies.telephony) return { status: "skipped", entityId: callId };
      const call = await loadTransferredCall(dependencies.domain, { businessId, callId });
      const limiter = call ? dependencies.telephony.forNumber(call.carrier)?.transferredCalls : undefined;
      if (!call || !limiter) return { status: "skipped", entityId: callId };
      // A Twilio error throws, so the queue retries the job.
      const result = await limiter.endTransferredLegs({ parentCallId: call.carrierCallId, providerPhoneIds: call.providerPhoneIds, maxMs: TRANSFERRED_CALL_MAX_MS });
      if (result.status === "not_ours") {
        // The stored id names a call on another trunk or number. Nothing was touched.
        console.warn(JSON.stringify({ event: "call.transfer_cap_not_ours", callId }));
        return { status: "skipped", entityId: callId };
      }
      if (result.ended.length) console.info(JSON.stringify({ event: "call.transfer_capped", callId, carrier: limiter.carrier, legs: result.ended }));
      // A leg that started later, after a second transfer, waits for its own cap.
      if (result.waitUntil) return { status: "deferred", entityId: callId, retryAt: result.waitUntil };
      return { status: result.ended.length ? "completed" : "skipped", entityId: callId };
    }
    case "call.saveRecording": {
      // Copies OpenAI's stored stereo recording into our storage so it follows
      // the plan's retention like every other call recording.
      const businessId = businessIdOrThrow(job);
      const callId = String(job.payload.callId ?? "");
      const sessionId = String(job.payload.sessionId ?? "");
      const attempt = Number(job.payload.attempt) || 1;
      if (!dependencies.storage || !dependencies.liveSessions || !callId || !sessionId) return { status: "skipped", entityId: callId };
      // Delivery is at least once, so a repeated job finds the copy made.
      if (await liveCallHasRecording(dependencies.domain, { businessId, callId })) return { status: "skipped", entityId: callId };
      let body: Uint8Array;
      try {
        body = new Uint8Array(await (await dependencies.liveSessions.downloadRecording(sessionId)).arrayBuffer());
      } catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error ? (error as { status?: number }).status : undefined;
        // 404 and 409 mean OpenAI hasn't finished the recording; anything else won't get better.
        if (status === 404 || status === 409) {
          if (attempt < LIVE_RECORDING_ATTEMPTS) {
            await retryLiveCallRecording(dependencies.domain, { businessId, callId, sessionId, attempt: attempt + 1 });
            return { status: "skipped", entityId: `${callId}:retry:${attempt + 1}` };
          }
          console.error(`[live] ${sessionId} recording never became available`);
        } else {
          console.error(`[live] ${sessionId} recording unavailable`, error instanceof Error ? error.message : error);
        }
        return { status: "skipped", entityId: callId };
      }
      // A storage or database failure throws, so the queue retries the job.
      await persistCallRecording(dependencies.domain, { businessId, callId, contentType: "audio/wav", body }, dependencies.storage);
      return { status: "completed", entityId: callId };
    }
    case "live.recoverOrphans": {
      // One job for all businesses. A job with a business comes from a
      // per-business scheduler of an older release, so it would repeat that
      // sweep once per business. Without GPT-Live there are no calls, and
      // without Redis no attach lock to tell a dead owner from a live one.
      if (job.businessId || !isLivePrototypeEnabled() || !dependencies.recoverLiveCall || dependencies.realtime?.status !== "ready") return { status: "skipped" };
      const startedBefore = new Date(Date.now() - ORPHANED_LIVE_CALL_MIN_AGE_MS);
      const outcomes: string[] = [];
      for (const businessId of await listBusinessesWithOpenLiveCalls(dependencies.domain, { startedBefore })) {
        // One business that fails to list doesn't hold up recovery for the rest.
        const open = await listOpenLiveCalls(dependencies.domain, { businessId, startedBefore }).catch((error: unknown) => {
          console.error(`[live] ${businessId} open call listing failed`, error instanceof Error ? error.message : error);
          return [];
        });
        for (const call of open) {
          outcomes.push(await dependencies.recoverLiveCall(call).catch((error: unknown) => {
            console.error(`[live] ${call.sessionId} recovery failed`, error instanceof Error ? error.message : error);
            return "failed";
          }));
        }
      }
      const acted = outcomes.filter((outcome) => outcome === "attached" || outcome === "finished").length;
      return { status: acted > 0 ? "completed" : "skipped", entityId: String(acted) };
    }
    case "billing.syncUsage": {
      const usageEventId = String(job.payload.usageEventId ?? "");
      const businessId = usageEventId ? businessIdOrThrow(job) : null;
      const polarClient = dependencies.polar;
      // A business on a package owes its partner's Stripe for its own overage, whatever the event owes Polar.
      // Each half runs whatever happens to the other, so a partner's Stripe that keeps failing never holds
      // back the host's own Polar bill. The job then fails, and its retry sends only what's still pending.
      const failures: unknown[] = [];
      const attempt = async (half: () => Promise<JobResult | null>): Promise<JobResult | null> => {
        try {
          return await half();
        } catch (error) {
          failures.push(error);
          return null;
        }
      };
      const stripe = businessId ? await attempt(async () => await syncStripeOverage(dependencies, { businessId, usageEventId })) : null;
      const polar = businessId && polarClient ? await attempt(async () => await syncPolarUsage(dependencies, polarClient, { businessId, usageEventId })) : null;
      if (failures.length) {
        // Polar says to retry usage sent during maintenance, and its external id
        // makes each event idempotent. Stay off the job's attempts while its
        // outage window runs, then let the queue retry as before.
        const transient = failures.find((error) => error instanceof PolarRequestError && error.transient);
        if (transient && businessId && usageEventId) {
          const elapsed = Date.now() - (execution.queuedAtMs ?? Date.now());
          if (elapsed < PROVIDER_RETRY_WINDOW_MS) return { status: "deferred", entityId: usageEventId, retryAt: providerRetryAt(elapsed) };
        }
        throw failures[0];
      }
      if (stripe?.status === "completed") return stripe;
      return polar ?? stripe ?? (polarClient ? { status: "skipped" } : { status: "skipped", entityId: usageEventId });
    }
    case "billing.reconcile": {
      const providerEventId = String(job.payload.providerEventId ?? "");
      if (!providerEventId) return { status: "skipped" };
      const reconciled = await reconcileBillingProviderEvent(dependencies.domain, { businessId: businessIdOrThrow(job), providerEventId });
      return { status: reconciled ? "completed" : "skipped", entityId: providerEventId };
    }
    case "billing.refreshUnitEconomics": {
      const businessId = businessIdOrThrow(job);
      const monthKey = typeof job.payload.monthKey === "string" ? job.payload.monthKey : undefined;
      const rollupId = await refreshUnitEconomicsMonth(dependencies.domain, { businessId, ...(monthKey ? { monthKey } : {}) });
      return rollupId ? { status: "completed", entityId: rollupId } : { status: "skipped", entityId: businessId };
    }
    case "billing.createCheckout": {
      const businessId = businessIdOrThrow(job);
      const requestId = String(job.payload.requestId ?? "");
      if (!requestId) return { status: "skipped", entityId: requestId };
      if (!await claimBillingCheckoutRequest(dependencies.domain, { businessId, requestId })) return retryAfterLease(await billingCheckoutLeaseEndsAt(dependencies.domain, { businessId, requestId }), requestId);
      if (!dependencies.polar?.createCheckout) {
        await markBillingCheckoutFailed(dependencies.domain, { businessId, requestId, error: "Billing checkout provider is not configured." });
        return { status: "skipped", entityId: requestId };
      }
      const request = await loadBillingCheckoutRequest(dependencies.domain, { businessId, requestId });
      if (!request) return { status: "skipped", entityId: requestId };
      let checkout!: ProviderCheckout;
      try {
        const appUrl = (process.env.APP_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
        const planUrl = `${appUrl}/${request.onboardingStage === "complete" ? "settings/plan" : "onboarding/plan"}`;
        checkout = await dependencies.polar.createCheckout({
          productId: polarCheckoutProductId(request.target, request.billingInterval),
          customerEmail: request.customerEmail,
          externalCustomerId: request.externalCustomerId,
          successUrl: `${appUrl}/billing/success?requestId=${encodeURIComponent(requestId)}`,
          // Polar's back arrow. Someone leaving checkout hasn't paid, so it
          // returns to the plan page without the success marker.
          returnUrl: planUrl,
          idempotencyKey: `billing-checkout:${requestId}`,
        });
      } catch (error) {
        const failure = providerFailure(error);
        if (failure.transient) {
          // Polar is unreachable, not refusing. Keep the request processing and
          // try again after a delay, within the outage window.
          const retry = await deferBillingCheckoutRequest(dependencies.domain, { businessId, requestId });
          if (retry.status === "deferred") {
            logCheckout("billing.checkout_deferred", {
              requestId,
              target: request.target,
              interval: request.billingInterval,
              status: failure.status ?? 0,
              elapsedMs: Date.now() - (execution.queuedAtMs ?? Date.now()),
              retryInMs: retry.retryAt.getTime() - Date.now(),
            });
            return { status: "deferred", entityId: requestId, retryAt: retry.retryAt };
          }
          if (retry.status !== "failed") return { status: "skipped", entityId: requestId };
        }
        // A checkout someone waited on failed for good. Fail the job once, with
        // no retry, so error tracking raises it.
        await markBillingCheckoutFailed(dependencies.domain, { businessId, requestId, error: providerFailureReason(failure) });
        throw new UnrecoverableError(`Checkout failed: ${providerFailureReason(failure)}`);
      }
      await markBillingCheckoutCreated(dependencies.domain, { businessId, requestId, ...checkout });
      logCheckout("billing.checkout_created", {
        requestId,
        target: request.target,
        interval: request.billingInterval,
        elapsedMs: Date.now() - (execution.queuedAtMs ?? Date.now()),
      });
      return { status: "completed", entityId: requestId };
    }
    case "billing.createExtraNumbersCheckout": {
      // The extra numbers add-on: a monthly subscription beside the plan's, bought once before the first extra number.
      const businessId = businessIdOrThrow(job);
      const requestId = String(job.payload.requestId ?? "");
      if (!requestId) return { status: "skipped", entityId: requestId };
      if (!await claimBillingCheckoutRequest(dependencies.domain, { businessId, requestId })) return retryAfterLease(await billingCheckoutLeaseEndsAt(dependencies.domain, { businessId, requestId }), requestId);
      const productId = extraNumbersProductId(process.env);
      if (!dependencies.polar?.createCheckout || !productId) {
        await markBillingCheckoutFailed(dependencies.domain, { businessId, requestId, error: productId ? "Billing checkout provider is not configured." : "POLAR_EXTRA_NUMBERS_PRODUCT_ID is not set." });
        return { status: "skipped", entityId: requestId };
      }
      const request = await loadExtraNumbersCheckoutRequest(dependencies.domain, { businessId, requestId });
      if (!request) return { status: "skipped", entityId: requestId };
      let checkout!: ProviderCheckout;
      try {
        const appUrl = (process.env.APP_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
        const pageUrl = request.agentId ? `${appUrl}/agents/${encodeURIComponent(request.agentId)}/channels/phone` : `${appUrl}/workspace/billing`;
        checkout = await dependencies.polar.createCheckout({
          productId,
          customerEmail: request.customerEmail,
          externalCustomerId: request.externalCustomerId,
          successUrl: `${pageUrl}?extraNumbersCheckout=${encodeURIComponent(requestId)}`,
          returnUrl: pageUrl,
          idempotencyKey: `extra-numbers-checkout:${requestId}`,
        });
      } catch (error) {
        const failure = providerFailure(error);
        if (failure.transient) {
          const retry = await deferBillingCheckoutRequest(dependencies.domain, { businessId, requestId });
          if (retry.status === "deferred") {
            logCheckout("billing.checkout_deferred", { requestId, target: "extra_numbers", interval: "monthly", status: failure.status ?? 0, elapsedMs: Date.now() - (execution.queuedAtMs ?? Date.now()), retryInMs: retry.retryAt.getTime() - Date.now() });
            return { status: "deferred", entityId: requestId, retryAt: retry.retryAt };
          }
          if (retry.status !== "failed") return { status: "skipped", entityId: requestId };
        }
        await markBillingCheckoutFailed(dependencies.domain, { businessId, requestId, error: providerFailureReason(failure) });
        throw new UnrecoverableError(`Checkout failed: ${providerFailureReason(failure)}`);
      }
      await markBillingCheckoutCreated(dependencies.domain, { businessId, requestId, ...checkout });
      logCheckout("billing.checkout_created", { requestId, target: "extra_numbers", interval: "monthly", elapsedMs: Date.now() - (execution.queuedAtMs ?? Date.now()) });
      return { status: "completed", entityId: requestId };
    }
    case "billing.syncExtraNumbersSubscription": {
      // The add-on bills only while the plan is live: canceled at the end of its period when the plan ends, renewing again when it's back.
      const businessId = businessIdOrThrow(job);
      const change = await extraNumbersSubscriptionChange(dependencies.domain, { businessId });
      if (!change) return { status: "skipped", entityId: businessId };
      if (!dependencies.polar?.setCancelAtPeriodEnd) throw new Error("Polar isn't configured, so the extra numbers subscription can't follow the plan.");
      // Polar's webhook then records the change; until it does, a repeat asks for the same thing.
      await dependencies.polar.setCancelAtPeriodEnd(change);
      return { status: "completed", entityId: businessId };
    }
    case "billing.createPartnerCheckout": {
      // A partner's tier belongs to no business, so the job names the partner.
      const partnerId = String(job.payload.partnerId ?? "");
      const requestId = String(job.payload.requestId ?? "");
      if (!isUuid(partnerId) || !isUuid(requestId)) return { status: "skipped", entityId: requestId };
      const request = { partnerId, requestId };
      if (!await claimPartnerCheckoutRequest(dependencies.domain, request)) return retryAfterLease(await partnerCheckoutLeaseEndsAt(dependencies.domain, request), requestId);
      if (!dependencies.polar?.createCheckout) {
        await markPartnerCheckoutFailed(dependencies.domain, { ...request, error: "Billing checkout provider is not configured." });
        return { status: "skipped", entityId: requestId };
      }
      const checkoutRequest = await loadPartnerCheckoutRequest(dependencies.domain, request);
      if (!checkoutRequest) return { status: "skipped", entityId: requestId };
      const productId = partnerTierProductId(process.env, checkoutRequest.tier, checkoutRequest.billingInterval);
      if (!productId) {
        await markPartnerCheckoutFailed(dependencies.domain, { ...request, error: "The tier's Polar product is not configured." });
        return { status: "skipped", entityId: requestId };
      }
      let checkout!: ProviderCheckout;
      try {
        const billingUrl = `${checkoutRequest.returnOrigin}/partner/${partnerId}/billing`;
        checkout = await dependencies.polar.createCheckout({
          productId,
          customerEmail: checkoutRequest.customerEmail,
          externalCustomerId: checkoutRequest.externalCustomerId,
          successUrl: `${billingUrl}?checkout=${encodeURIComponent(requestId)}`,
          // Polar's back arrow: someone leaving checkout hasn't paid, so they land on the page they left.
          returnUrl: billingUrl,
          idempotencyKey: `partner-checkout:${requestId}`,
        });
      } catch (error) {
        const failure = providerFailure(error);
        if (failure.transient) {
          // Polar is unreachable, not refusing. Keep the request processing and
          // try again after a delay, within the outage window.
          const retry = await deferPartnerCheckoutRequest(dependencies.domain, request);
          if (retry.status === "deferred") {
            logCheckout("billing.partner_checkout_deferred", {
              requestId,
              tier: checkoutRequest.tier,
              interval: checkoutRequest.billingInterval,
              status: failure.status ?? 0,
              elapsedMs: Date.now() - (execution.queuedAtMs ?? Date.now()),
              retryInMs: retry.retryAt.getTime() - Date.now(),
            });
            return { status: "deferred", entityId: requestId, retryAt: retry.retryAt };
          }
          if (retry.status !== "failed") return { status: "skipped", entityId: requestId };
        }
        // A checkout someone waited on failed for good. Fail the job once, with
        // no retry, so error tracking raises it.
        await markPartnerCheckoutFailed(dependencies.domain, { ...request, error: providerFailureReason(failure) });
        throw new UnrecoverableError(`Checkout failed: ${providerFailureReason(failure)}`);
      }
      await markPartnerCheckoutCreated(dependencies.domain, { ...request, ...checkout });
      logCheckout("billing.partner_checkout_created", {
        requestId,
        tier: checkoutRequest.tier,
        interval: checkoutRequest.billingInterval,
        elapsedMs: Date.now() - (execution.queuedAtMs ?? Date.now()),
      });
      return { status: "completed", entityId: requestId };
    }
    case "billing.reconcilePartner": {
      const partnerId = String(job.payload.partnerId ?? "");
      const providerEventId = String(job.payload.providerEventId ?? "");
      if (!isUuid(partnerId) || !isUuid(providerEventId)) return { status: "skipped", entityId: providerEventId };
      const reconciled = await reconcilePartnerTier(dependencies.domain, { partnerId, providerEventId });
      // A tier the partner now pays for keeps its trial number. A retry converts it if this run died first.
      if (reconciled) await keepPartnerTrialNumber(dependencies.domain, { partnerId });
      return { status: reconciled ? "completed" : "skipped", entityId: providerEventId };
    }
    case "billing.chargePartnerNumbers": {
      // Polar charges a partner, under its own customer, what the host pays for each month of each number past its tier's included ones.
      // A deployment that bills no tiers charges no month, so its months settle without Polar.
      const tierBilling = partnerFeatures(process.env).tierBilling;
      const polar = dependencies.polar;
      if (tierBilling && !polar) return { status: "skipped" };
      const result = await settlePartnerNumberCharges(dependencies.domain, {
        tierBilling,
        report: async (charge) => {
          if (!polar) throw new Error("Polar isn't configured, so a partner's extra number can't be charged.");
          await polar.recordUsage({
            eventName: billingMeterEventNames.partnerExtraNumbers,
            externalCustomerId: partnerBillingKey(charge.partnerId),
            quantity: charge.amountCents,
            timestamp: charge.periodStart.toISOString(),
            idempotencyKey: charge.idempotencyKey,
            businessId: charge.businessId,
            usageKind: "partner_extra_number",
          });
        },
      });
      return { status: result.settled > 0 ? "completed" : "skipped", entityId: `${result.settled}:${result.charged}` };
    }
    case "billing.chargeExtraNumbers": {
      // Polar charges a business on Starter, Pro or Enterprise, under its own customer, each month of each number past its plan's
      // included one, through the monthly extra numbers add-on. Only a cloud business on a live plan with a live add-on has such
      // months, so without Polar there's nothing to charge.
      const polar = dependencies.polar;
      if (!polar) return { status: "skipped" };
      const result = await settleExtraNumberCharges(dependencies.domain, {
        report: async (charge) => {
          await polar.recordUsage({
            eventName: billingMeterEventNames.extraNumbers,
            externalCustomerId: charge.billingKey,
            quantity: charge.amountCents,
            // When it's reported, not when the month began: a month that waited for the add-on lands in its current period.
            timestamp: new Date().toISOString(),
            idempotencyKey: charge.idempotencyKey,
            businessId: charge.businessId,
            usageKind: "extra_number",
          });
        },
      });
      return { status: result.settled > 0 ? "completed" : "skipped", entityId: `${result.settled}:${result.charged}` };
    }
    case "billing.syncPolar": {
      if (!dependencies.billingSync) return { status: "skipped" };
      const { mode, report, applied } = await syncPolarBilling(dependencies.domain, { ...dependencies.billingSync, env: process.env });
      // The run's whole report, for whoever reads it before the sync is switched to apply.
      console.info(JSON.stringify({
        event: "ops.billing.sync",
        mode,
        ...report.summary,
        applied,
        rows: report.rows.map((row) => ({ businessId: row.businessId, subscriptionId: row.polar?.subscriptionId ?? null, match: row.match, reasons: row.reasons, change: row.change, ...(row.skipped ? { skipped: row.skipped } : {}) })),
      }));
      return { status: applied > 0 ? "completed" : "skipped", entityId: `${mode}:${report.summary.changes}:${applied}` };
    }
    case "partnerLifecycle.advance": {
      // The clock moves each partner whose tier ended on: its businesses pause after 30 days, and at 90 the host deletes them.
      const result = await advancePartnerLifecycles(dependencies.domain);
      return { status: result.moved > 0 || result.deleted > 0 ? "completed" : "skipped", entityId: `${result.moved}:${result.deleted}` };
    }
    case "partnerDomain.provision": {
      // A partner's domain belongs to no business, so the job names it.
      const domainId = String(job.payload.domainId ?? "");
      if (!isUuid(domainId) || !dependencies.customDomains) return { status: "skipped", entityId: domainId };
      const outcome = await provisionPartnerCustomDomain(dependencies.domain, dependencies.customDomains, { domainId });
      return { status: outcome === "provisioned" ? "completed" : "skipped", entityId: domainId };
    }
    case "partnerDomain.check": {
      if (!dependencies.customDomains) return { status: "skipped" };
      // A domain the provider or DNS couldn't answer for waits for its next check; only a run where nothing answered fails.
      const result = await checkPartnerCustomDomains(dependencies.domain, dependencies.customDomains);
      return { status: result.checked > 0 ? "completed" : "skipped", entityId: `${result.checked}:${result.activated}:${result.failed}:${result.unanswered}` };
    }
    case "partnerDomain.remove": {
      const hostname = String(job.payload.hostname ?? "");
      const providerHostnameId = String(job.payload.providerHostnameId ?? "");
      // A domain another provider set up stays with it: this deployment can't reach that provider any more.
      const hostnames = dependencies.customDomains?.hostnames;
      if (!hostname || !providerHostnameId || !hostnames || job.payload.provider !== hostnames.kind) return { status: "skipped", entityId: providerHostnameId };
      const outcome = await removePartnerCustomHostname(dependencies.domain, hostnames, { hostname, providerHostnameId });
      return { status: outcome === "removed" ? "completed" : "skipped", entityId: providerHostnameId };
    }
    case "notification.dispatch": {
      const businessId = businessIdOrThrow(job);
      const operatorDeliveryId = String(job.payload.operatorDeliveryId ?? "");
      return await deliverOutbound(dependencies.domain, dependencies, operatorDeliveryId ? { kind: "operatorNotification", businessId, deliveryId: operatorDeliveryId } : { kind: "notification", businessId, notificationId: String(job.payload.notificationId ?? "") }, execution);
    }
    case "notification.dailySummary": {
      const businessId = businessIdOrThrow(job);
      const result = await queueDailyOperatorSummaries(dependencies.domain, { businessId });
      return { status: result.queued > 0 ? "completed" : "skipped", entityId: `${businessId}:${result.queued}` };
    }
    case "notification.productUpdates": {
      const businessId = businessIdOrThrow(job);
      const posted = await postProductUpdates(dependencies.domain, { businessId, entries: dependencies.productUpdates ?? PRODUCT_UPDATE_ENTRIES });
      return { status: posted.length ? "completed" : "skipped", entityId: `${businessId}:${posted.length}` };
    }
    case "conversation.finalizeSession": {
      const callId = String(job.payload.callId ?? "");
      if (!callId) return { status: "skipped" };
      const businessId = businessIdOrThrow(job);
      const generated = await generateCallSummary(dependencies, { businessId, callId });
      const result = await finalizeConversationSession(dependencies.domain, { businessId, callId, ...(generated ? { generated } : {}) });
      return { status: result.finalized ? "completed" : "skipped", entityId: result.sessionId ?? callId };
    }
    case "conversation.expireTeamRequest": {
      // A website visitor asked for a person: hand the chat back to the agent if nobody joined.
      const conversationId = String(job.payload.conversationId ?? "");
      const requestedAt = new Date(String(job.payload.requestedAt ?? ""));
      if (!conversationId || !Number.isFinite(requestedAt.getTime())) return { status: "skipped" };
      const businessId = businessIdOrThrow(job);
      const result = await expireTeamRequest(dependencies.domain, { businessId, conversationId, requestedAt, locale: normalizeRuntimeLocale(typeof job.payload.locale === "string" ? job.payload.locale : undefined) });
      return { status: result.expired ? "completed" : "skipped", entityId: conversationId };
    }
    case "privacy.scrubMessage": {
      const businessId = businessIdOrThrow(job);
      const continuation = productEventRetentionContinuation(job);
      const result = continuation ? undefined : await runPrivacyRetentionSweep(dependencies.domain, { businessId });
      const queuedAtMs = execution.queuedAtMs ?? Date.now();
      const before = continuation?.before ?? new Date(queuedAtMs - sentProductEventRetentionMs);
      const chainId = continuation?.chainId ?? createHash("sha256")
        .update(`${businessId}:${execution.queueJobId ?? job.jobId}:${queuedAtMs}`)
        .digest("hex")
        .slice(0, 32);
      let deleted = 0;
      let hasMore = false;
      for (let batch = 0; batch < sentProductEventRetentionMaxBatches; batch += 1) {
        const batchDeleted = await deleteSentProductEventsBefore(dependencies.domain, {
          businessId,
          before,
          limit: sentProductEventRetentionBatchSize,
        });
        deleted += batchDeleted;
        hasMore = batchDeleted === sentProductEventRetentionBatchSize;
        if (!hasMore) break;
      }
      if (hasMore) {
        const nextSequence = (continuation?.sequence ?? 0) + 1;
        if (!dependencies.enqueueProductEventRetentionContinuation) {
          throw new Error("Product event retention continuation queue is not configured.");
        }
        await dependencies.enqueueProductEventRetentionContinuation({
          businessId,
          before,
          chainId,
          sequence: nextSequence,
          availableAt: new Date(Date.now() + sentProductEventRetentionContinuationDelayMs),
        });
      }
      return {
        status: "completed",
        entityId: result ? JSON.stringify(result) : `${businessId}:${deleted}`,
      };
    }
    case "privacy.deleteRecording": {
      if (!dependencies.storage) return { status: "skipped", entityId: String(job.payload.callId ?? "") };
      const callId = String(job.payload.callId ?? "");
      const objectId = typeof job.payload.objectId === "string" ? job.payload.objectId : undefined;
      const input = { businessId: businessIdOrThrow(job), callId, ...(objectId ? { objectId } : {}) };
      // Only the retention sweep queues this job, so the retention switch always applies.
      const deleted = await deleteCallRecordingForRetention(dependencies.domain, input, dependencies.storage);
      return { status: deleted ? "completed" : "skipped", entityId: callId };
    }
    case "privacy.deleteStoredObjects": {
      // Queued when a business is deleted, so the job names no business.
      const objectKeys = Array.isArray(job.payload.objectKeys) ? job.payload.objectKeys.filter((key): key is string => typeof key === "string" && key.length > 0) : [];
      if (!dependencies.storage || objectKeys.length === 0) return { status: "skipped", entityId: String(objectKeys.length) };
      const deleted = await deleteStoredObjects(dependencies.storage, objectKeys);
      return { status: "completed", entityId: String(deleted) };
    }
    case "privacy.cleanupPendingUpload": {
      if (!dependencies.storage) return { status: "skipped", entityId: businessIdOrThrow(job) };
      const deleted = await deleteExpiredObjectsForBusiness(dependencies.domain, { businessId: businessIdOrThrow(job) }, dependencies.storage);
      return { status: deleted > 0 ? "completed" : "skipped", entityId: String(deleted) };
    }
    case "phoneNumber.provision": {
      const businessId = businessIdOrThrow(job); const claimId = String(job.payload.claimId ?? "");
      if (!claimId || !dependencies.telephony) return { status: "skipped", entityId: claimId };
      const claim = await claimNumberProvisioning(dependencies.domain, { businessId, claimId });
      // A worker killed mid-purchase leaves the claim provisioning. Retry once its lease ends instead of leaving it stuck.
      if (!claim) return retryAfterLease(await numberProvisioningLeaseEndsAt(dependencies.domain, { businessId, claimId }), claimId);
      const carrier = claim.carrier;
      const { inventory, routing } = dependencies.telephony.forNumber(carrier) ?? {};
      let purchased = false; let providerPhoneId: string | undefined;
      try {
        if (!inventory || !routing) throw new Error(`${carrier} can't sell or route numbers on this deployment. Check its credentials.`);
        // Failing the claim is better than buying a number that can't answer.
        const missing = routing.missingSetup();
        if (missing) throw new Error(missing);
        const countryCode = claim.selection?.countryCode;
        const kind = claim.selection?.kind;
        if (typeof countryCode !== "string" || (kind !== "local" && kind !== "mobile" && kind !== "toll_free")) throw new Error("The number claim doesn't say which country and kind of number it buys.");
        // A number that counts against a partner's tier costs the partner what the host pays for it, so read that before buying it.
        const monthlyCostCents = claim.countsForPartner ? (await inventory.getPhoneNumberMonthlyPrice({ countryCode, kind })).monthlyCents : undefined;
        // An order an earlier attempt left with the carrier is checked again, not placed twice.
        const owned = claim.providerOrderId ? null : await inventory.findOwnedPhoneNumber({ e164: claim.e164 });
        let smsUrl: string | undefined; let boughtConnectionId: string | undefined;
        if (owned) providerPhoneId = owned.providerPhoneId;
        else {
          // A number from a business's own registration goes under it, not the deployment's.
          const registration = await purchaseRegistrationFor(dependencies.domain, { businessId, selection: claim.selection });
          const result = await inventory.purchasePhoneNumber({ e164: claim.e164, countryCode, kind, label: `LobbyStack ${businessId}`, ...(claim.providerOrderId ? { pendingOrderId: claim.providerOrderId } : {}), ...(registration ? { registration } : {}) });
          providerPhoneId = result.providerPhoneId; smsUrl = result.smsUrl; boughtConnectionId = result.carrierConnectionId; purchased = true;
        }
        // Calls reach GPT-Live only through the carrier's SIP path, so a number that can't join it is released.
        const { target, carrierConnectionId } = await routing.routeNumber({ providerPhoneId, mode: "receptionist", carrierConnectionId: boughtConnectionId });
        const phoneNumberId = await completeNumberProvisioning(dependencies.domain, { businessId, claimId, carrier, e164: claim.e164, providerPhoneId, carrierConnectionId, voiceUrl: target, ...(smsUrl ? { smsUrl } : {}), ...(monthlyCostCents !== undefined ? { monthlyCostCents } : {}) });
        // A carrier that forwards refused calls itself learns where to once the number belongs to the business.
        if (routing.forwardsRefusedCalls) await enqueueRouting(dependencies.domain, { businessId, phoneNumberId });
        return { status: "completed", entityId: phoneNumberId };
      } catch (error) {
        if (error instanceof NumberOrderPendingError && inventory) {
          // The carrier is still working on the order, such as a review of a country's documents. Check it again later.
          if (Date.now() - claim.reservedAt.getTime() < NUMBER_ORDER_MAX_WAIT_MS) {
            const retryAt = await deferNumberProvisioning(dependencies.domain, { businessId, claimId, providerOrderId: error.orderId });
            return { status: "deferred", entityId: claimId, retryAt };
          }
          // Given up: a number the order already put on the account would be billed with no business, so release it.
          const late = await inventory.findOwnedPhoneNumber({ e164: claim.e164 }).catch(() => null);
          if (late) await inventory.releasePhoneNumber({ providerPhoneId: late.providerPhoneId }).catch(() => undefined);
        }
        if (purchased && providerPhoneId && inventory) await inventory.releasePhoneNumber({ providerPhoneId }).catch(() => undefined);
        await failNumberProvisioning(dependencies.domain, { businessId, claimId, unavailable: inventory?.isNumberUnavailableError(error) ?? false });
        throw error;
      }
    }
    case "phoneNumber.reclaim": {
      const businessId = businessIdOrThrow(job);
      const phoneNumberId = String(job.payload.phoneNumberId ?? "");
      // A due number, or one a release left reclaiming for over an hour, such as when its worker stopped. Releasing it again is safe.
      const releasable = () => and(lte(phoneNumbers.reclaimScheduledAt, new Date()), or(eq(phoneNumbers.status, "active"), and(eq(phoneNumbers.status, "reclaiming"), lte(phoneNumbers.updatedAt, new Date(Date.now() - STUCK_RECLAIM_MS)))));
      if (!phoneNumberId) {
        const queued = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
          const due = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, businessId), releasable()));
          for (const number of due) {
            // One key per hour, so a release that failed is tried again by the next sweep.
            await enqueueOutbox(tx, { topic: "phoneNumber.reclaim", businessId, aggregateType: "phone_number", aggregateId: number.id, dedupeKey: `phone-number:${number.id}:reclaim:${new Date().toISOString().slice(0, 13)}`, payload: { phoneNumberId: number.id } });
          }
          return due.length;
        });
        return { status: queued > 0 ? "completed" : "skipped", entityId: `${businessId}:${queued}` };
      }
      // Every hosted business texts from the shared sender, so it's never released, whatever its workspace's plan.
      const sharedSender = sharedSmsSender();
      const claimed = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
        const rows = await tx.update(phoneNumbers)
          .set({ status: "reclaiming", updatedAt: new Date() })
          .where(and(eq(phoneNumbers.id, phoneNumberId), eq(phoneNumbers.businessId, businessId), releasable(), ...(sharedSender ? [ne(phoneNumbers.e164, sharedSender)] : [])))
          .returning({ id: phoneNumbers.id, providerPhoneId: phoneNumbers.providerPhoneId, carrier: phoneNumbers.carrier, e164: phoneNumbers.e164, reclaimReason: phoneNumbers.reclaimReason });
        return rows[0] ?? null;
      });
      if (!claimed) return { status: "skipped", entityId: phoneNumberId };
      try {
        if (claimed.providerPhoneId) {
          const inventory = dependencies.telephony?.forNumber(claimed.carrier)?.inventory;
          if (!inventory) throw new Error(`${claimed.carrier} phone-number release is not configured.`);
          await inventory.releasePhoneNumber({ providerPhoneId: claimed.providerPhoneId });
        }
        await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
          const released = await tx.update(phoneNumbers).set({ status: "reclaimed", voiceEnabled: false, smsEnabled: false, reclaimScheduledAt: null, updatedAt: new Date() }).where(and(eq(phoneNumbers.id, claimed.id), eq(phoneNumbers.businessId, businessId), eq(phoneNumbers.status, "reclaiming"))).returning({ id: phoneNumbers.id });
          // A number replaced by a new one goes quietly. One a trial or an ended plan gave up tells the team it's gone.
          if (released.length && (claimed.reclaimReason === "trial" || claimed.reclaimReason === "subscription_ended")) await postNumberReleasedInTransaction(tx, { businessId, phoneNumberId: claimed.id, e164: claimed.e164, trial: claimed.reclaimReason === "trial" });
        });
        return { status: "completed", entityId: phoneNumberId };
      } catch (error) {
        // A number the carrier no longer has is released already, such as by hand at the carrier.
        if (isCarrierNumberMissingError(error) && isCarrierId(claimed.carrier)) {
          await markNumberMissingAtCarrier(dependencies.domain, { businessId, phoneNumberId: claimed.id, carrier: claimed.carrier, job: "release" });
          return { status: "completed", entityId: phoneNumberId };
        }
        await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
          await tx.update(phoneNumbers).set({ status: "active", updatedAt: new Date() }).where(and(eq(phoneNumbers.id, claimed.id), eq(phoneNumbers.businessId, businessId), eq(phoneNumbers.status, "reclaiming")));
        });
        throw error;
      }
    }
    case "phoneNumber.releaseDeleted": {
      // Queued when a business is deleted, so the job names no business and its number has no row left.
      const providerPhoneId = typeof job.payload.providerPhoneId === "string" ? job.payload.providerPhoneId : "";
      const e164 = typeof job.payload.e164 === "string" ? job.payload.e164 : null;
      if (!providerPhoneId) return { status: "skipped", entityId: "" };
      // Every hosted business texts from the shared sender, so it's never released.
      if (isSharedSmsSender(e164)) return { status: "skipped", entityId: providerPhoneId };
      const inventory = dependencies.telephony?.forNumber(jobCarrier(job))?.inventory;
      if (!inventory) throw new Error(`${jobCarrier(job)} phone-number release is not configured.`);
      try {
        await inventory.releasePhoneNumber({ providerPhoneId });
      } catch (error) {
        // A number the provider no longer has is released already, such as by a reclaim that was under way.
        // Its business and row are gone, so nothing is left to mark.
        if (!isCarrierNumberMissingError(error)) throw error;
        return { status: "skipped", entityId: providerPhoneId };
      }
      return { status: "completed", entityId: providerPhoneId };
    }
    case "phoneNumber.reconcileCarrier": {
      // Reads every business's numbers, so it needs the dispatcher to list them.
      const carriers = dependencies.telephony?.carriers;
      const dispatcher = dependencies.dispatcher;
      if (!dispatcher || !carriers) return { status: "skipped" };
      const runs: CarrierReconciliation[] = [];
      for (const carrier of CARRIER_IDS) {
        const inventory = carriers[carrier]?.inventory;
        if (!inventory) continue;
        const run = await reconcileCarrierNumbers(dependencies.domain, { carrier, inventory, listBusinesses: () => listAllBusinessIds(dispatcher), sharedSender: sharedSmsSender() });
        await reportCarrierReconciliation(dependencies, run);
        runs.push(run);
      }
      return { status: runs.some((run) => run.markedMissing > 0) ? "completed" : "skipped", entityId: runs.map((run) => `${run.carrier}:${run.skipped ?? run.markedMissing}`).join(",") };
    }
    case "phoneNumber.route": {
      const businessId = businessIdOrThrow(job);
      const phoneNumberId = String(job.payload.phoneNumberId ?? "");
      if (!phoneNumberId || !dependencies.telephony) return { status: "skipped", entityId: phoneNumberId };
      // The trial decides where calls go now, whatever this job asked for, so jobs that run out of order agree.
      const desired = await desiredNumberRouting(dependencies.domain, { businessId, phoneNumberId });
      if (!desired) return { status: "skipped", entityId: phoneNumberId };
      const routing = dependencies.telephony.forNumber(desired.carrier)?.routing;
      if (!routing) throw new Error(`${desired.carrier} can't route numbers on this deployment. Check its credentials.`);
      const refusedCallsForwardTo = routing.forwardsRefusedCalls ? await resolveRefusedCallForward(dependencies.domain, { businessId, e164: desired.e164 }) : undefined;
      let routed: Awaited<ReturnType<typeof routing.routeNumber>>;
      try {
        routed = await routing.routeNumber({ providerPhoneId: desired.providerPhoneId, mode: desired.mode, carrierConnectionId: desired.carrierConnectionId, ...(refusedCallsForwardTo !== undefined ? { refusedCallsForwardTo } : {}) });
      } catch (error) {
        // A number the carrier no longer has, such as one released by hand at the carrier, has nowhere to route.
        if (!isCarrierNumberMissingError(error)) throw error;
        await markNumberMissingAtCarrier(dependencies.domain, { businessId, phoneNumberId, carrier: desired.carrier, job: "route" });
        return { status: "skipped", entityId: phoneNumberId };
      }
      const { target, carrierConnectionId } = routed;
      await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
        await tx.update(phoneNumbers).set({ voiceWebhookTargetUrl: target, voiceWebhookStatus: "synced", voiceWebhookLastSyncedAt: new Date(), ...(refusedCallsForwardTo !== undefined ? { refusedCallsForwardTo: desired.mode === "receptionist" ? refusedCallsForwardTo : null } : {}), ...(carrierConnectionId ? { carrierConnectionId } : {}), updatedAt: new Date() }).where(and(eq(phoneNumbers.id, phoneNumberId), eq(phoneNumbers.businessId, businessId)));
      });
      return { status: "completed", entityId: `${phoneNumberId}:${desired.mode}` };
    }
    case "numberRegistration.sync": {
      const businessId = businessIdOrThrow(job);
      return await syncNumberRegistration(dependencies.domain, dependencies.telephony, { businessId, registrationId: String(job.payload.registrationId ?? "") });
    }
    case "numberRegistration.sweep":
      return await sweepNumberRegistrations(dependencies.domain, { businessId: businessIdOrThrow(job) });
    case "numberRegistration.discard": {
      // Queued when a business is deleted, so the job names no business and its registration has no row left.
      const registrationId = typeof job.payload.registrationId === "string" ? job.payload.registrationId : "";
      if (!registrationId) return { status: "skipped", entityId: "" };
      const registrar = dependencies.telephony?.forNumber(jobCarrier(job))?.registrar;
      if (!registrar) throw new Error(`${jobCarrier(job)} number registration is not configured.`);
      const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
      const documentIds = Array.isArray(job.payload.documentIds) ? job.payload.documentIds.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
      return await discardNumberRegistration(registrar, { registrationId, endUserId: text(job.payload.endUserId), addressId: text(job.payload.addressId), documentIds }, { queuedAtMs: execution.queuedAtMs });
    }
    case "numberRegistration.purchase": {
      const businessId = businessIdOrThrow(job);
      return await purchaseRegisteredNumber(dependencies.domain, dependencies.telephony, { businessId, registrationId: String(job.payload.registrationId ?? "") });
    }
    case "numberTrial.sweep": {
      const businessId = businessIdOrThrow(job);
      const swept = await sweepNumberTrial(dependencies.domain, { businessId });
      const reminders = await sweepNumberReleases(dependencies.domain, { businessId });
      const rerouted = await refreshStaleRefusedCallForwards(dependencies.domain, { businessId });
      // An owner on the number waitlist hears within the hour that numbers opened in their country.
      const waitlisted = await queueNumberWaitlistEmails(dependencies.domain, { businessId });
      return { status: swept.ended || swept.emails.length || reminders || rerouted || waitlisted ? "completed" : "skipped", entityId: businessId };
    }
    case "phoneNumber.releaseEmail": {
      const businessId = businessIdOrThrow(job);
      const phoneNumberId = String(job.payload.phoneNumberId ?? "");
      const kind = job.payload.kind === "canceled" ? "canceled" : "release_soon";
      if (!dependencies.email) return { status: "skipped", entityId: phoneNumberId };
      const content = await loadNumberReleaseEmail(dependencies.domain, { businessId, phoneNumberId });
      if (!content) return { status: "skipped", entityId: phoneNumberId };
      // The host's own email, with the host's prices, from LobbyStack. A
      // partner's businesses never get it, so its job carries no brand.
      const brand = await emailBrand(dependencies.domain, HOST_EMAIL_BRAND);
      const date = (value: unknown) => (typeof value === "string" ? new Intl.DateTimeFormat(intlLocale(content.locale), { month: "long", day: "numeric", timeZone: content.timezone }).format(new Date(value)) : "");
      const variables = {
        kind,
        locale: content.locale,
        firstName: content.firstName,
        number: content.number,
        periodEnd: date(job.payload.periodEnd),
        releaseDate: date(job.payload.releaseAt),
        url: `${brand.origin}/workspace/billing`,
      };
      await dependencies.email.sendTemplate({ template: "number_release", to: content.to, subject: numberReleaseEmailSubject(variables), variables, brand, idempotencyKey: job.idempotencyKey, ...emailSender(brand, {}) });
      return { status: "completed", entityId: `${phoneNumberId}:${kind}` };
    }
    case "numberTrial.sendEmail": {
      const businessId = businessIdOrThrow(job);
      const trialId = String(job.payload.trialId ?? "");
      const kind = job.payload.email;
      if (!dependencies.email) return { status: "skipped", entityId: trialId };
      if (!trialId || (kind !== "day10" && kind !== "day13" && kind !== "ended" && kind !== "minutes_out")) throw new Error("Invalid number trial email payload.");
      const content = await loadNumberTrialEmail(dependencies.domain, { businessId, trialId, email: kind });
      if (!content) return { status: "skipped", entityId: trialId };
      // The host's own email, with the host's prices, from LobbyStack. A
      // partner's businesses never get it, so its job carries no brand.
      const brand = await emailBrand(dependencies.domain, HOST_EMAIL_BRAND);
      const endDate = content.endsAt
        // The trial's last day is the day before endsAt, which is midnight that ends it.
        ? new Intl.DateTimeFormat(intlLocale(content.locale), { month: "long", day: "numeric", timeZone: content.timezone }).format(new Date(content.endsAt.getTime() - 1))
        : "";
      const variables = {
        kind,
        locale: content.locale,
        firstName: content.firstName,
        businessName: content.businessName,
        trialNumber: content.trialNumber,
        forwardTo: content.forwardTo ?? "",
        endDate,
        calls: String(content.callsAnswered),
        url: `${brand.origin}/workspace/billing`,
      };
      await dependencies.email.sendTemplate({ template: "number_trial", to: content.to, subject: numberTrialEmailSubject(variables), variables, brand, idempotencyKey: job.idempotencyKey, ...emailSender(brand, {}) });
      return { status: "completed", entityId: `${trialId}:${kind}` };
    }
    case "prospectDemo.expire": {
      const expired = await expireProspectDemos(dependencies.domain);
      return { status: expired > 0 ? "completed" : "skipped", entityId: String(expired) };
    }
    case "onboarding.sendFollowup":
      // The founder's check-in is gone. One scheduled before it went sends nothing.
      // The last were due a day after onboarding, so this case can go once a release has run for a few days.
      return { status: "skipped" };
    case "onboarding.sendWelcome": {
      const businessId = businessIdOrThrow(job);
      if (!dependencies.email) return { status: "skipped" };
      const welcome = await queueWelcomeEmail(dependencies.domain, { businessId });
      if (welcome.status === "waiting") return { status: "deferred", entityId: businessId, retryAt: welcome.retryAt };
      return { status: welcome.status === "queued" ? "completed" : "skipped", entityId: businessId };
    }
    case "onboarding.sendPlanReminder": {
      const businessId = businessIdOrThrow(job);
      if (!dependencies.email) return { status: "skipped" };
      const reminder = await queuePlanReminderEmail(dependencies.domain, { businessId, reminder: planReminderOf(job.payload) });
      return { status: reminder.status === "queued" ? "completed" : "skipped", entityId: businessId };
    }
    case "affiliate.generatePayoutRun": {
      const periodKey = typeof job.payload.periodKey === "string" && job.payload.periodKey.trim() ? job.payload.periodKey.trim() : undefined;
      const createdAt = typeof job.payload.createdAt === "string" && job.payload.createdAt.trim() ? job.payload.createdAt.trim() : undefined;
      const result = await generateAffiliatePayoutRun(dependencies.domain, { ...(periodKey ? { periodKey } : {}), ...(createdAt ? { createdAt } : {}) });
      return { status: "completed", entityId: result.payoutRunId };
    }
    case "outbox.backlogSample": {
      const businessId = businessIdOrThrow(job);
      const backlog = await countPublishableOutboxMessages(dependencies.domain, { businessId });
      if (backlog <= 0) return { status: "skipped", entityId: `${businessId}:0` };
      await recordOutboxBacklogSample(dependencies, { businessId, backlog });
      return { status: "completed", entityId: `${businessId}:${bucketOutboxBacklog(backlog)}` };
    }
    case "telemetry.flush": {
      const businessId = businessIdOrThrow(job);
      if (!dependencies.productAnalytics) return { status: "skipped", entityId: businessId };
      const events = await loadPendingProductEvents(dependencies.domain, { businessId });
      if (events.length === 0) return { status: "skipped", entityId: businessId };
      await dependencies.productAnalytics.capture(events.map((event) => ({ event: event.name, distinctId: event.distinctId, properties: redactTelemetryProperties(event.properties as TelemetryProperties), timestamp: event.occurredAt.toISOString() })));
      const sent = await markProductEventsSent(dependencies.domain, { businessId, eventIds: events.map((event) => event.id) });
      return { status: sent > 0 ? "completed" : "skipped", entityId: `${businessId}:${sent}` };
    }
    case "webhook.deliver": {
      const deliveryId = String(job.payload.deliveryId ?? "");
      const attempt = Number(job.payload.attempt ?? 1);
      if (!deliveryId || !Number.isSafeInteger(attempt) || attempt < 1) return { status: "skipped" };
      const result = await processWebhookDelivery(dependencies.domain, { businessId: businessIdOrThrow(job), deliveryId, attempt, send: dependencies.webhookSender ?? defaultWebhookSender() });
      return { status: result.outcome === "succeeded" || result.outcome === "retry_scheduled" || result.outcome === "failed" ? "completed" : "skipped", entityId: `${deliveryId}:${attempt}:${result.outcome}` };
    }
    case "api.retention": {
      const businessId = businessIdOrThrow(job);
      const result = await pruneApiHistory(dependencies.domain, { businessId });
      return { status: result.events + result.idempotencyKeys > 0 ? "completed" : "skipped", entityId: `${businessId}:${result.events}:${result.idempotencyKeys}` };
    }
    case "api.partnerRetention": {
      const { deleted } = await prunePartnerApiIdempotencyKeys(dependencies.domain);
      return { status: deleted > 0 ? "completed" : "skipped", entityId: String(deleted) };
    }
    case "numberTrial.pruneMarks": {
      const { deleted } = await pruneNumberTrialMarks(dependencies.domain);
      return { status: deleted > 0 ? "completed" : "skipped", entityId: String(deleted) };
    }
    case "realtime.publish": {
      if (!dependencies.realtime) return { status: "skipped" };
      const event = realtimeEventSchema.parse({ id: randomUUID(), type: String(job.payload.type ?? "document.progressed"), businessId: businessIdOrThrow(job), entityId: typeof job.payload.entityId === "string" ? job.payload.entityId : undefined, revision: typeof job.payload.revision === "number" ? job.payload.revision : undefined, occurredAt: new Date().toISOString(), payload: job.payload, trace: job.trace });
      await dependencies.realtime.publish(`${process.env.REDIS_PREFIX ?? "lobbystack"}:realtime:${event.businessId}`, JSON.stringify(event));
      return { status: "completed", ...(event.entityId ? { entityId: event.entityId } : {}) };
    }
  }
  throw new Error(`Worker handler is not configured for ${(job as JobEnvelope).type}.`);
}

let sharedWebhookSender: WebhookSender | undefined;
function defaultWebhookSender(): WebhookSender {
  sharedWebhookSender ??= createWebhookSender();
  return sharedWebhookSender;
}

async function updateWebsiteIngestion(db: Database, input: { businessId: string; websiteIngestionJobId: string; status: string; error: string }): Promise<void> {
  await withBusinessTransaction(db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await tx.update(websiteIngestionJobs).set({ status: input.status, errorCount: 1, lastError: input.error, updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.id, input.websiteIngestionJobId), eq(websiteIngestionJobs.businessId, input.businessId)));
  });
}

const terminalSmsStatuses = new Set(["sent", "delivered", "undelivered", "failed", "canceled"]);
const terminalCallStatuses = new Set(["busy", "canceled", "completed", "failed", "no-answer"]);

/** Queues a routing job for the number, which applies the trial's routing and the refused-call forward. */
async function enqueueRouting(domain: DomainContext, input: { businessId: string; phoneNumberId: string }): Promise<void> {
  await withBusinessTransaction(domain.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await enqueueNumberRouting(tx, { businessId: input.businessId, phoneNumberId: input.phoneNumberId, mode: "receptionist" });
  });
}

/**
 * The carrier a job names, or Twilio for a job queued before jobs named one.
 * A carrier this build doesn't know stays as named, so the job fails instead
 * of going to Twilio.
 */
function jobCarrier(job: JobEnvelope): string {
  return typeof job.payload.carrier === "string" && job.payload.carrier ? job.payload.carrier : "twilio";
}

function isTerminalSmsStatus(status: string): boolean {
  return terminalSmsStatuses.has(status.toLowerCase());
}

function isTerminalCallStatus(status: string): boolean {
  return terminalCallStatuses.has(status.toLowerCase());
}

async function loadKnowledgeSource(db: Database, input: { businessId: string; documentId: string }): Promise<{ objectKey: string; contentType: string } | null> {
  return await withBusinessTransaction(db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const row = (await tx.select({ objectKey: storageObjects.objectKey, contentType: storageObjects.contentType })
      .from(knowledgeDocuments)
      .innerJoin(storageObjects, and(eq(storageObjects.id, knowledgeDocuments.storageObjectId!), eq(storageObjects.businessId, input.businessId)))
      .where(and(eq(knowledgeDocuments.id, input.documentId), eq(knowledgeDocuments.businessId, input.businessId)))
      .limit(1))[0];
    return row ?? null;
  });
}

/**
 * Ask the text model for a one-line summary and the caller's name before the
 * call is finalized. Any failure returns undefined and finalization falls back
 * to the transcript heuristic, so a model outage never blocks the call log.
 */
async function generateCallSummary(
  dependencies: WorkerDependencies,
  input: { businessId: string; callId: string },
): Promise<GeneratedCallSummary | undefined> {
  if (!dependencies.callSummarizer) return undefined;
  const summaryInput = await loadCallSummaryInput(dependencies.domain, input);
  if (!summaryInput || !hasSummarizableTranscript(summaryInput.transcript)) return undefined;
  const startedAt = performance.now();
  try {
    const result = await dependencies.callSummarizer.summarize({
      transcript: summaryInput.transcript,
      locale: summaryInput.locale,
      disposition: summaryInput.disposition,
    });
    await recordAiGenerationEvent(dependencies.domain, {
      ...result.usage,
      businessId: input.businessId,
      operation: "call.summary",
      callId: input.callId,
      conversationId: summaryInput.conversationId,
    }).catch(() => undefined);
    return {
      ...(summaryInput.needsSummary ? { summary: result.summary } : {}),
      ...(summaryInput.needsCallerName ? { callerName: result.callerName } : {}),
    };
  } catch (error) {
    // Only a stable category is recorded: provider errors can echo transcript text.
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    await recordAiGenerationEvent(dependencies.domain, {
      ...dependencies.callSummarizer.modelId,
      businessId: input.businessId,
      operation: "call.summary",
      callId: input.callId,
      conversationId: summaryInput.conversationId,
      latencyMs: performance.now() - startedAt,
      isError: true,
      error: timedOut ? "generation_timeout" : "generation_failed",
    }).catch(() => undefined);
    return undefined;
  }
}

/**
 * Writes the business profile from its knowledge with AI. Skips a business
 * with no knowledge yet, and knowledge that hasn't changed since the last
 * profile unless someone asked to regenerate it.
 */
async function generateBusinessProfile(dependencies: WorkerDependencies, input: { businessId: string; force: boolean }): Promise<{ result: JobResult; outcome: ProfileRegenerateOutcome | null }> {
  const skipped = { status: "skipped", entityId: input.businessId } as const;
  const writer = dependencies.businessProfileWriter;
  if (!writer) return { result: skipped, outcome: "failed" };
  const profileInput = await loadBusinessProfileInput(dependencies.domain, { businessId: input.businessId });
  if (!profileInput) return { result: skipped, outcome: null };
  if (!profileInput.sources.length) {
    // Every source is gone: a generated profile would describe removed content.
    const reset = profileInput.profileSource === "generated" && await resetGeneratedBusinessProfile(dependencies.domain, { businessId: input.businessId, businessName: profileInput.businessName });
    return { result: { status: reset ? "completed" : "skipped", entityId: input.businessId }, outcome: "empty" };
  }
  if (!input.force && profileInput.profileSource === "generated" && profileInput.fingerprint === profileInput.currentFingerprint) return { result: skipped, outcome: "completed" };
  const startedAt = performance.now();
  let profile: string | null;
  try {
    const result = await writer.write({ businessName: profileInput.businessName, locale: profileInput.locale, sources: profileInput.sources });
    profile = result.profile;
    await recordAiGenerationEvent(dependencies.domain, { ...result.usage, businessId: input.businessId, operation: "business.profile" }).catch(() => undefined);
  } catch (error) {
    // Only a stable category is recorded: provider errors can echo source text.
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    await recordAiGenerationEvent(dependencies.domain, { ...writer.modelId, businessId: input.businessId, operation: "business.profile", latencyMs: performance.now() - startedAt, isError: true, error: timedOut ? "generation_timeout" : "generation_failed" }).catch(() => undefined);
    throw error;
  }
  if (!profile) return { result: skipped, outcome: "empty" };
  const saved = await saveGeneratedBusinessProfile(dependencies.domain, { businessId: input.businessId, profile, fingerprint: profileInput.fingerprint });
  if (saved) await recordBusinessProfileGenerated(dependencies.domain, { businessId: input.businessId, profile, sourceCount: profileInput.sources.length });
  return { result: { status: saved ? "completed" : "skipped", entityId: input.businessId }, outcome: saved ? "completed" : null };
}

/**
 * Fills the opening hours with AI from the passages of the knowledge sources
 * that look like they state them. Skips hours a person set, knowledge with no
 * such passage, and passages already read. Hours the sources no longer state
 * stay as they are: removing them would stop booking again.
 */
async function extractBusinessHours(dependencies: WorkerDependencies, input: { businessId: string }): Promise<JobResult> {
  const extractor = dependencies.businessHoursExtractor;
  if (!extractor) return { status: "skipped", entityId: input.businessId };
  const hoursInput = await loadBusinessHoursInput(dependencies.domain, { businessId: input.businessId });
  if (!hoursInput || hoursInput.hoursSource === "operator" || hoursInput.fingerprint === hoursInput.currentFingerprint) return { status: "skipped", entityId: input.businessId };
  // Record the read even when there's nothing to extract, so the startup backfill doesn't queue this business again.
  if ((hoursInput.hoursSource === "none" && hoursInput.existingWindows > 0) || !hoursInput.sources.length) {
    await markBusinessHoursChecked(dependencies.domain, { businessId: input.businessId, fingerprint: hoursInput.fingerprint });
    return { status: "skipped", entityId: input.businessId };
  }
  const startedAt = performance.now();
  let extraction: Awaited<ReturnType<BusinessHoursExtractor["extract"]>>;
  try {
    extraction = await extractor.extract({ businessName: hoursInput.businessName, sources: hoursInput.sources });
    await recordAiGenerationEvent(dependencies.domain, { ...extraction.usage, businessId: input.businessId, operation: "business.hours" }).catch(() => undefined);
  } catch (error) {
    // Only a stable category is recorded: provider errors can echo source text.
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    await recordAiGenerationEvent(dependencies.domain, { ...extractor.modelId, businessId: input.businessId, operation: "business.hours", latencyMs: performance.now() - startedAt, isError: true, error: timedOut ? "generation_timeout" : "generation_failed" }).catch(() => undefined);
    throw error;
  }
  if (extraction.result.status !== "found") {
    await markBusinessHoursChecked(dependencies.domain, { businessId: input.businessId, fingerprint: hoursInput.fingerprint });
    return { status: "skipped", entityId: input.businessId };
  }
  const saved = await saveGeneratedBusinessHours(dependencies.domain, { businessId: input.businessId, hours: extraction.result.hours, fingerprint: hoursInput.fingerprint });
  return { status: saved ? "completed" : "skipped", entityId: input.businessId };
}

/** Runs `run` over `items`, at most `limit` at a time, keeping their order in the results. */
async function mapWithLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }));
  return results;
}

// Plain reads of a site's pages run a few at a time, and give up on what's left after this long.
const PAGE_CHECK_CONCURRENCY = 4;
const PAGE_CHECKS_MAX_MS = 3 * 60_000;

/** Reads each page a crawl just scraped with a plain request and keeps its validators and text fingerprint. Best effort. */
async function recordReadPageSignals(dependencies: WorkerDependencies, businessId: string, urls: string[]): Promise<void> {
  const fetcher = dependencies.pageFetcher;
  if (!fetcher || !urls.length) return;
  const deadline = Date.now() + PAGE_CHECKS_MAX_MS;
  try {
    const signals = await mapWithLimit(urls, PAGE_CHECK_CONCURRENCY, async (url): Promise<WebsitePageSignals> => {
      if (Date.now() > deadline) return { url, scraped: true };
      const check = await checkWebsitePage(fetcher, url).catch(() => ({ kind: "unreadable" as const }));
      return check.kind === "page" ? { url, scraped: true, etag: check.etag, lastModified: check.lastModified, fingerprint: check.fingerprint, textLength: check.textLength } : { url, scraped: true };
    });
    await saveWebsitePageSignals(dependencies.domain, { businessId, pages: signals });
  } catch (error) {
    console.error("[knowledge] page signals failed", error instanceof Error ? error.name : "unknown");
  }
}

/**
 * The weekly read of a website. It lists the pages a read would take, checks
 * each for a change with what costs nothing (the sitemap's lastmod, a
 * conditional request, the text's fingerprint), and sends only new and
 * changed pages to the crawling provider, within today's refresh budget.
 * Pages gone from the site go. Anything that fails leaves the website as it
 * was, with no bell item, and the bell hears of a refresh only when something
 * changed.
 */
async function refreshWebsite(
  dependencies: WorkerDependencies,
  input: { businessId: string; documentId: string; revision: number; websiteIngestionJobId: string; url: string; limit?: number; progress?: ReturnType<typeof throttledCrawlProgress> },
): Promise<JobResult> {
  const { businessId, documentId } = input;
  const crawler = dependencies.crawler!;
  const fetcher = dependencies.pageFetcher!;
  const counts = emptyRefreshCounts();
  const leaveAsItWas = async (error: string) => {
    await endFailedWebsiteRefresh(dependencies.domain, { businessId, documentId, expectedRevision: input.revision, error });
    await recordWebsiteRefreshed(dependencies.domain, { businessId, counts });
    return { status: "completed", entityId: `${documentId}:refresh` } satisfies JobResult;
  };
  const locale = await websiteCrawlLocale(dependencies.domain, { businessId });
  // Pages someone deleted from the website are neither checked nor read again.
  const exclude = await websiteExcludedPageUrls(dependencies.domain, { businessId, documentId });
  let listing: Awaited<ReturnType<NonNullable<typeof crawler.listPages>>>;
  try {
    listing = await crawler.listPages!({ url: input.url, locale, ...(input.limit !== undefined ? { limit: input.limit } : {}), ...(exclude.length ? { exclude } : {}) });
    listing = { ...listing, pages: withoutPages(listing.pages, exclude) };
  } catch (error) {
    return await leaveAsItWas(websiteNotFound(error) ? WEBSITE_NOT_FOUND_ERROR : "We couldn't list the website's pages.");
  }
  const stored = await loadStoredWebsitePages(dependencies.domain, { businessId, documentId });
  const key = (url: string) => websitePageUrl(url) ?? url;
  const rootKey = key(input.url);
  // Without a sitemap, the pages the last read took are the ones to check.
  const listed = listing.fromSitemap ? listing.pages : [...listing.pages, ...[...stored.keys()].filter((url) => !listing.pages.some((page) => key(page.url) === url)).map((url) => ({ url, lastModified: null }))];
  const candidates = listed.slice(0, Math.max(1, input.limit ?? listed.length));
  const listedKeys = new Set(candidates.map((page) => key(page.url)));
  const deadline = Date.now() + PAGE_CHECKS_MAX_MS;
  const checked = await mapWithLimit(candidates, PAGE_CHECK_CONCURRENCY, async (page) => {
    const previous = stored.get(key(page.url));
    const early = refreshBeforeCheck(page, previous);
    if (early) return { page, decision: early, check: null };
    // Past the time budget, a page waits for next week as it is.
    if (Date.now() > deadline) return { page, decision: { action: "skip", reason: "unreadable" } as RefreshDecision, check: null };
    const check: WebsitePageCheck = await checkWebsitePage(fetcher, page.url, previous ?? {}).catch(() => ({ kind: "unreadable" as const }));
    return { page, decision: refreshAfterCheck(previous, check, new Date()), check };
  });
  counts.checked = checked.length;
  const toScrape = checked.filter((entry) => entry.decision.action === "scrape");
  // The home page is the source itself and stays; any other page the site dropped, or that's gone, goes.
  const gone = new Set([...checked.filter((entry) => entry.decision.action === "remove").map((entry) => key(entry.page.url)), ...(listing.fromSitemap ? [...stored.keys()].filter((url) => !listedKeys.has(url)) : [])]);
  gone.delete(rootKey);

  const granted = await reserveWebsiteRefreshPages(dependencies.domain, { pages: toScrape.length });
  const sending = toScrape.slice(0, granted);
  counts.deferred = toScrape.length - sending.length;
  let scraped: Array<{ url: string; title?: string; markdown?: string; language?: string }> = [];
  if (sending.length) {
    try {
      scraped = await crawler.scrapePages!({ site: input.url, urls: sending.map((entry) => entry.page.url), ...(input.progress ? { onProgress: input.progress.report } : {}) });
    } catch (error) {
      await input.progress?.settle();
      if ((error as { outOfCredits?: unknown }).outOfCredits === true) {
        counts.outOfCredits = true;
        await stopWebsiteRefreshesToday(dependencies.domain);
      }
      counts.deferred += sending.length;
      return await leaveAsItWas((error as { outOfCredits?: unknown }).outOfCredits === true ? "Website crawling is out of credits." : websiteNotFound(error) ? WEBSITE_NOT_FOUND_ERROR : "Website crawling failed.");
    }
  }
  // A cancelled or replaced read stops here, before any page is indexed.
  if (input.progress && !await input.progress.settle()) return { status: "skipped", entityId: `${documentId}:refresh` };

  const changes = { updated: 0, added: 0, removed: 0 };
  const read = new Set<string>();
  const importGuard = { documentId, revision: input.revision };
  for (const page of scraped) {
    try {
      const indexed = await indexWebsitePage(dependencies, businessId, page, importGuard);
      if (indexed.chunkCount > 0) read.add(key(page.url));
      if (indexed.chunkCount > 0 && !indexed.reused) {
        if (stored.has(key(page.url))) changes.updated += 1;
        else changes.added += 1;
      }
    } catch (error) {
      // The page keeps what it had, and next week's refresh tries it again.
      console.error(`[knowledge] ${documentId} page failed`, error instanceof Error ? error.name : "unknown");
    }
  }
  counts.scraped = scraped.length;
  for (const entry of checked) if (entry.decision.action === "skip") counts.skipped[entry.decision.reason] += 1;

  // A page keeps what this refresh saw only when it's up to date: skipped as unchanged, or read again.
  const signals: WebsitePageSignals[] = [];
  for (const entry of checked) {
    const url = entry.page.url;
    const sitemapLastmod = entry.page.lastModified ?? null;
    const fresh = entry.decision.action === "skip" ? entry.decision.reason !== "unreadable" : entry.decision.action === "scrape" && read.has(key(url));
    if (!fresh) continue;
    const check = entry.check;
    signals.push({ url, sitemapLastmod, ...(entry.decision.action === "scrape" ? { scraped: true } : {}), ...(check?.kind === "page" ? { etag: check.etag, lastModified: check.lastModified, fingerprint: check.fingerprint, textLength: check.textLength } : {}) });
  }

  const kept = candidates.map((page) => page.url).filter((url) => !gone.has(key(url)));
  await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => {
    const finished = await tx.update(knowledgeDocuments).set({ status: "indexed", processingProgress: 100, error: null, revision: input.revision + 1, updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, documentId), eq(knowledgeDocuments.businessId, businessId), eq(knowledgeDocuments.status, "processing"), eq(knowledgeDocuments.revision, input.revision))).returning({ id: knowledgeDocuments.id });
    if (!finished.length) return;
    // Pages left as they were stay; only the ones the site dropped go.
    changes.removed = await replaceWebsitePagesInTransaction(tx, { businessId, documentId, selectedUrls: kept });
    await tx.update(websiteIngestionJobs).set({ status: "completed", importedCount: kept.length, indexedCount: kept.length, errorCount: 0, lastError: null, updatedAt: new Date() }).where(and(eq(websiteIngestionJobs.id, input.websiteIngestionJobId), eq(websiteIngestionJobs.businessId, businessId), ne(websiteIngestionJobs.status, "cancelled")));
    if (changes.updated + changes.added + changes.removed === 0) return;
    await enqueueOutbox(tx, { topic: "snapshot.refresh", businessId, aggregateType: "website_ingestion_job", aggregateId: input.websiteIngestionJobId, dedupeKey: `website-ingestion:${input.websiteIngestionJobId}:snapshot:${input.revision}`, payload: { businessId, reason: "website_ingestion_completed" } });
    await enqueueKnowledgeDerivedRefresh(tx, { businessId, reason: "website_ingestion_completed" });
    await postWebsiteRefreshedInTransaction(tx, { businessId, documentId, revision: input.revision, url: input.url, ...changes });
  });
  counts.removed = changes.removed;
  await saveWebsitePageSignals(dependencies.domain, { businessId, pages: signals });
  await recordWebsiteRefreshed(dependencies.domain, { businessId, counts });
  return { status: "completed", entityId: `${documentId}:refresh:${counts.scraped}` };
}

/** Whether the crawler said the website's host doesn't exist, so trying again can't help. */
function websiteNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { websiteNotFound?: unknown }).websiteNotFound === true;
}

/** The pages whose address isn't one someone deleted from the website, however the crawler wrote it. */
function withoutPages<T extends { url: string }>(pages: T[], exclude: readonly string[]): T[] {
  if (!exclude.length) return pages;
  const excluded = new Set(exclude.map(pageExclusionKey).filter((key): key is string => key !== null));
  return pages.filter((page) => !excluded.has(pageExclusionKey(page.url) ?? ""));
}

async function indexWebsitePage(
  dependencies: WorkerDependencies,
  businessId: string,
  page: { url: string; title?: string; markdown?: string },
  importGuard?: { documentId: string; revision: number },
): Promise<{ chunkCount: number; reused: boolean }> {
  // Script text a scrape left in the page isn't knowledge, and it fills the business's storage.
  const text = cleanPageMarkdown(page.markdown ?? "");
  if (!text || !page.url) return { chunkCount: 0, reused: false };
  if (importGuard) {
    const active = await withBusinessTransaction(dependencies.domain.db, { businessId, actorType: "worker" }, async (tx) => (await tx.select({ id: knowledgeDocuments.id }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, importGuard.documentId), eq(knowledgeDocuments.businessId, businessId), eq(knowledgeDocuments.revision, importGuard.revision), eq(knowledgeDocuments.status, "processing"))).limit(1)).length > 0);
    if (!active) return { chunkCount: 0, reused: false };
    // A page whose text hasn't changed since the last read keeps its chunks and embeddings.
    const unchanged = await reuseUnchangedWebsitePage(dependencies.domain, { businessId, documentId: importGuard.documentId, sourceRevision: importGuard.revision, sourceUrl: page.url, title: page.title ?? page.url, text, embeddingFingerprint: dependencies.embeddings?.embeddingFingerprint });
    if (unchanged) return { chunkCount: unchanged.chunkCount, reused: true };
    // One page failing must not fail the whole import; the crawl loop counts it.
    const result = await indexKnowledgeText(dependencies, { businessId, documentId: importGuard.documentId, text, websitePage: { sourceUrl: page.url, title: page.title ?? page.url, sourceRevision: importGuard.revision }, deferFailure: true });
    return { chunkCount: result.chunkCount, reused: false };
  }
  const documentId = await upsertWebsiteDocument(dependencies.domain, { businessId, sourceUrl: page.url, title: page.title ?? page.url });
  const result = await indexKnowledgeText(dependencies, { businessId, documentId, text });
  return { chunkCount: result.chunkCount, reused: false };
}

async function indexKnowledgeText(
  dependencies: WorkerDependencies,
  input: { businessId: string; documentId: string; text: string; websitePage?: { sourceUrl: string; title: string; sourceRevision: number }; deferFailure?: boolean },
): Promise<{ chunkCount: number }> {
  const chunks = chunkText(input.text);
  chunkCount.record(chunks.length, { operation: "knowledge.index" });
  const embeddingProvider = dependencies.embeddings;
  if (!embeddingProvider) {
    if (!input.deferFailure) await markKnowledgeDocumentFailed(dependencies.domain, {
      businessId: input.businessId,
      documentId: input.documentId,
      ...(input.websitePage ? { expectedRevision: input.websitePage.sourceRevision } : {}),
      error: "Knowledge embedding provider is not configured.",
    });
    throw new Error("Knowledge embedding provider is not configured.");
  }
  // A crawled page is small, so only a whole document is worth checking before paying to embed it.
  const limitError = input.websitePage ? undefined : await checkKnowledgeStorageLimit(dependencies.domain, { businessId: input.businessId, documentId: input.documentId, text: input.text });
  if (limitError) {
    await markKnowledgeDocumentFailed(dependencies.domain, { businessId: input.businessId, documentId: input.documentId, error: limitError });
    return { chunkCount: 0 };
  }

  let embeddings: number[][];
  try {
    embeddings = await embedKnowledgeChunks(dependencies.domain, embeddingProvider, input.businessId, chunks);
  } catch (error) {
    embeddingFailures.add(1, { operation: "knowledge.index" });
    if (!input.deferFailure) await markKnowledgeDocumentFailed(dependencies.domain, {
      businessId: input.businessId,
      documentId: input.documentId,
      ...(input.websitePage ? { expectedRevision: input.websitePage.sourceRevision } : {}),
      error: "Knowledge embedding provider failed.",
    });
    throw error;
  }

  const indexStartedAt = performance.now();
  const { embeddingFingerprint } = embeddingProvider;
  const prepared = { businessId: input.businessId, documentId: input.documentId, text: input.text, embeddings, ...(embeddingFingerprint ? { embeddingFingerprint } : {}) };
  const indexed = input.websitePage ? await indexCrawledWebsitePage(dependencies.domain, { ...prepared, ...input.websitePage }) : await indexDocumentText(dependencies.domain, prepared);
  indexDuration.record(performance.now() - indexStartedAt, { operation: "knowledge.index" });
  return indexed;
}

function polarCheckoutProductId(target: "starter" | "pro", billingInterval: "monthly" | "annual"): string {
  const key = `POLAR_${target.toUpperCase()}_${billingInterval.toUpperCase()}_PRODUCT_ID`;
  const productId = process.env[key];
  if (!productId) throw new Error(`${key} is required for checkout.`);
  return productId;
}
