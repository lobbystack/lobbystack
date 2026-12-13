import { createHash } from "node:crypto";

import { and, count, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";

import { calls, productEvents, refusedCallForwards, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { FORWARDED_CALL_LIMIT_SECONDS } from "@lobbystack/providers/telephony/transferPhone";
import { billingErrorCodes, MAX_PHONE_CALL_MS, MAX_WEB_CALL_MAX_DURATION_MS, type BillingPlanSlug } from "@lobbystack/shared";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import { postBusinessNotificationInTransaction } from "./businessNotifications";
import type { DomainContext } from "./context";
import { loadBusinessBilling } from "./entitlement";
import { recordProductEventBestEffort } from "./productEvents";

// A plan's limit on calls at once (billingPlanCatalog's concurrentCalls).
// startCall checks it when it records a call, before the carrier or the
// browser gets an answer, so a refused phone call is rejected with SIP 503
// and forwards like a call out of minutes, and a browser call gets a 429.
// Forwards on Twilio have a limit of their own, the same number
// (admitRefusedCallForwardInTransaction): a business on all its calls at once
// still forwards the next call, but can't take any number of calls through its
// own phone. Telnyx sends no callback when a forward ends, so its forwards
// aren't counted.

/**
 * The worker ends every call at its duration limit, at most
 * MAX_PHONE_CALL_MS on the phone and MAX_WEB_CALL_MAX_DURATION_MS in a
 * browser. A call still open 5 minutes past that lost its end to a crash or a
 * lost webhook, so it no longer takes a slot. Orphan recovery finishes such
 * calls when it can; until then they don't block the business.
 */
export const CONCURRENT_CALL_STALE_MS = Math.max(MAX_PHONE_CALL_MS, MAX_WEB_CALL_MAX_DURATION_MS) + 5 * 60_000;

/** A business's limit on calls at once, read once per call. Null means no limit. */
export type ConcurrentCallLimit = { plan: BillingPlanSlug; limit: number | null };

export type ConcurrentCallRefusal = { limit: number; plan: BillingPlanSlug };

export type ConcurrentCallLimitError = Error & { status: 429; code: typeof billingErrorCodes.concurrentCallLimitReached; limit: number; plan: BillingPlanSlug };

export function concurrentCallLimitError(refusal: ConcurrentCallRefusal): ConcurrentCallLimitError {
  return Object.assign(new Error(billingErrorCodes.concurrentCallLimitReached), { status: 429 as const, code: billingErrorCodes.concurrentCallLimitReached, limit: refusal.limit, plan: refusal.plan });
}

export function isConcurrentCallLimitError(error: unknown): error is ConcurrentCallLimitError {
  return error instanceof Error && "code" in error && error.code === billingErrorCodes.concurrentCallLimitReached;
}

/**
 * Twilio ends a forward at FORWARDED_CALL_LIMIT_SECONDS, after at most a
 * minute of ringing. A forward still open 5 minutes past that lost its
 * <Dial> action callback, so it no longer takes a slot.
 */
export const REFUSED_CALL_FORWARD_STALE_MS = FORWARDED_CALL_LIMIT_SECONDS * 1_000 + 5 * 60_000;

/** The business's calls in progress: not ended, not a blocked caller hung up on, and not stale. */
export async function countOpenCallsInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<number> {
  const since = new Date((input.now ?? new Date()).getTime() - CONCURRENT_CALL_STALE_MS);
  const [row] = await tx.select({ open: count() }).from(calls).where(and(
    eq(calls.businessId, input.businessId),
    isNull(calls.endedAt),
    ne(calls.status, "blocked"),
    gt(calls.startedAt, since),
  ));
  return row?.open ?? 0;
}

/** The business's forwards in progress on Twilio: not reported over and not stale. */
export async function countOpenRefusedCallForwardsInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<number> {
  const since = new Date((input.now ?? new Date()).getTime() - REFUSED_CALL_FORWARD_STALE_MS);
  const [row] = await tx.select({ open: count() }).from(refusedCallForwards).where(and(
    eq(refusedCallForwards.businessId, input.businessId),
    isNull(refusedCallForwards.endedAt),
    gt(refusedCallForwards.startedAt, since),
  ));
  return row?.open ?? 0;
}

/**
 * Reads the business's limit and, when it has one, holds the business's
 * admission lock until the transaction ends. Call it before anything else in
 * the transaction that records a call: two calls arriving together then
 * queue on the lock, and the second counts the first once it commits. Read
 * committed takes a new snapshot for each statement, so the count after the
 * lock sees it. A plan with no limit takes no lock.
 */
export async function lockConcurrentCallsInTransaction(tx: DatabaseTransaction, input: { businessId: string }): Promise<ConcurrentCallLimit> {
  const { plan, entitlement } = await loadBusinessBilling(tx, input.businessId);
  if (entitlement.concurrentCalls === null) return { plan, limit: null };
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`concurrent-calls:${input.businessId}`}, 0))`);
  return { plan, limit: entitlement.concurrentCalls };
}

/** Whether one more call fits under the limit, counting the calls in progress. Null when it fits. */
export async function concurrentCallRefusalInTransaction(tx: DatabaseTransaction, input: { businessId: string; limit: ConcurrentCallLimit; now?: Date }): Promise<ConcurrentCallRefusal | null> {
  if (input.limit.limit === null) return null;
  const open = await countOpenCallsInTransaction(tx, input);
  return open < input.limit.limit ? null : { limit: input.limit.limit, plan: input.limit.plan };
}

/** The same check without the lock. */
async function readConcurrentCallRefusalInTransaction(tx: DatabaseTransaction, input: { businessId: string; now?: Date }): Promise<ConcurrentCallRefusal | null> {
  const { plan, entitlement } = await loadBusinessBilling(tx, input.businessId);
  return await concurrentCallRefusalInTransaction(tx, { businessId: input.businessId, limit: { plan, limit: entitlement.concurrentCalls }, ...(input.now ? { now: input.now } : {}) });
}

/** How long a carrier's retry of a refused call counts as the same call. Telnyx retries within seconds. */
export const REFUSED_CALL_RETRY_WINDOW_MS = 10 * 60_000;

/** A SIP Call-ID as a short hash, so the event can name the call without carrying the carrier's ID. */
export function sipCallKey(sipCallId: string): string {
  return createHash("sha256").update(sipCallId).digest("hex").slice(0, 32);
}

/** Whether a refusal of the call with this key is already recorded, within the retry window. */
async function refusalRecorded(context: DomainContext, input: { businessId: string; sipCallKey: string; now: Date }): Promise<boolean> {
  try {
    return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
      const rows = await tx.select({ id: productEvents.id }).from(productEvents).where(and(
        eq(productEvents.businessId, input.businessId),
        eq(productEvents.name, "voice.concurrent_limit_reached"),
        gt(productEvents.occurredAt, new Date(input.now.getTime() - REFUSED_CALL_RETRY_WINDOW_MS)),
        sql`${productEvents.properties}->>'sipCallKey' = ${input.sipCallKey}`,
      )).limit(1);
      return rows.length > 0;
    });
  } catch {
    return false;
  }
}

/**
 * Records a call the limit turned away: the voice.concurrent_limit_reached
 * event, and a bell notification for the business's admins, at most one a
 * day, that links to the plans. `notify: false` skips the notification, for
 * an operator's own test call, which shows the error on screen. A carrier
 * that retries a refused call, as Telnyx does once after a 503, sends the
 * same SIP Call-ID, so a second refusal with `sipCallId` records nothing.
 * Never throws: the caller is waiting on the refusal.
 */
export async function recordConcurrentCallRefusal(context: DomainContext, input: ConcurrentCallRefusal & { businessId: string; channel: "voice" | "web_voice"; provider: string; notify?: boolean; sipCallId?: string; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  const key = input.sipCallId ? sipCallKey(input.sipCallId) : undefined;
  if (key && await refusalRecorded(context, { businessId: input.businessId, sipCallKey: key, now })) return;
  await recordProductEventBestEffort(context, {
    name: "voice.concurrent_limit_reached",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: { channel: input.channel, provider: input.provider, plan: input.plan, limit: input.limit, ...(key ? { sipCallKey: key } : {}) },
  });
  if (input.notify === false) return;
  try {
    await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
      await postBusinessNotificationInTransaction(tx, { businessId: input.businessId, kind: "calls_at_limit", key: `calls_at_limit:${now.toISOString().slice(0, 10)}`, params: { limit: input.limit }, now });
    });
  } catch (error) {
    console.error("[voice] couldn't post the calls-at-limit notification", error instanceof Error ? error.message : error);
  }
}

/**
 * Whether Twilio may forward a call the agent didn't take to the business's
 * own phone. Forwards don't count toward calls at once, since a business on
 * all of them forwards the next call, but they have their own limit of the
 * same number. Takes the business's admission lock, so two forwards can't
 * race past it. An admitted forward is recorded under Twilio's call ID until
 * endRefusedCallForward; a retried webhook finds that record and is admitted
 * again. Forwards too old to count are deleted here. Null when the forward
 * may go ahead.
 */
export async function admitRefusedCallForwardInTransaction(tx: DatabaseTransaction, input: { businessId: string; providerCallId: string; now?: Date }): Promise<ConcurrentCallRefusal | null> {
  const now = input.now ?? new Date();
  const limit = await lockConcurrentCallsInTransaction(tx, { businessId: input.businessId });
  const existing = await tx.select({ id: refusedCallForwards.id }).from(refusedCallForwards).where(and(eq(refusedCallForwards.businessId, input.businessId), eq(refusedCallForwards.providerCallId, input.providerCallId))).limit(1);
  if (existing.length) return null;
  if (limit.limit !== null && await countOpenRefusedCallForwardsInTransaction(tx, { businessId: input.businessId, now }) >= limit.limit) return { limit: limit.limit, plan: limit.plan };
  await tx.delete(refusedCallForwards).where(and(eq(refusedCallForwards.businessId, input.businessId), lt(refusedCallForwards.startedAt, new Date(now.getTime() - REFUSED_CALL_FORWARD_STALE_MS))));
  await tx.insert(refusedCallForwards).values({ businessId: input.businessId, providerCallId: input.providerCallId, startedAt: now }).onConflictDoNothing();
  return null;
}

/** admitRefusedCallForwardInTransaction in a transaction of its own. */
export async function admitRefusedCallForward(context: DomainContext, input: { businessId: string; providerCallId: string; now?: Date }): Promise<ConcurrentCallRefusal | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await admitRefusedCallForwardInTransaction(tx, input));
}

/** Frees a forward's slot once Twilio reports its <Dial> over. A repeated callback changes nothing. */
export async function endRefusedCallForward(context: DomainContext, input: { businessId: string; providerCallId: string; endedAt?: Date }): Promise<void> {
  const endedAt = input.endedAt ?? new Date();
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await tx.update(refusedCallForwards).set({ endedAt, updatedAt: endedAt }).where(and(eq(refusedCallForwards.businessId, input.businessId), eq(refusedCallForwards.providerCallId, input.providerCallId), isNull(refusedCallForwards.endedAt)));
  });
}

/**
 * Whether a browser call may start, checked before it opens a session at
 * OpenAI, which bills even a call that never starts. Without the lock: the
 * call's record checks again under it. Records a refusal.
 */
export async function checkWebCallRoom(context: DomainContext, input: { businessId: string; provider: string; notify?: boolean }): Promise<ConcurrentCallRefusal | null> {
  const refusal = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await readConcurrentCallRefusalInTransaction(tx, { businessId: input.businessId }));
  if (refusal) await recordConcurrentCallRefusal(context, { businessId: input.businessId, channel: "web_voice", provider: input.provider, ...refusal, ...(input.notify === false ? { notify: false } : {}) });
  return refusal;
}
