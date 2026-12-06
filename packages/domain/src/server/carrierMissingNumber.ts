import { and, eq, inArray } from "drizzle-orm";

import { numberTrials, phoneNumbers, withBusinessTransaction } from "@lobbystack/db";
import type { CarrierId } from "@lobbystack/providers/telephony/types";
import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import { resolveBusinessNotificationsInTransaction } from "./businessNotifications";
import type { DomainContext } from "./context";
import { postNumberReleasedInTransaction, trialNumberPaidForInTransaction } from "./numberTrials";
import { recordProductEventInTransaction } from "./productEvents";

/** The reclaim reason of a number the carrier no longer had when we called it. */
export const CARRIER_MISSING_REASON = "carrier_missing";

/** The reclaim reasons of numbers nobody pays for any more: a free trial's, and one an ended plan gives up. */
export const UNPAID_RECLAIM_REASONS = ["trial", "subscription_ended"] as const;

/**
 * What the row must still be, checked under the row lock, for a job that
 * found the number missing from a list rather than from a call on it.
 */
export type MissingNumberExpectation = {
  /** The carrier's id the job looked for. */
  providerPhoneId: string;
  /** When the job started reading the carrier's list. A row changed since may have been bought or kept after it. */
  unchangedSince: Date;
};

/**
 * The carrier no longer has a number the business holds, such as one released
 * at the carrier by hand. Marks the number reclaimed as a release does, with
 * carrier_missing as its reason and updatedAt as when, and closes the trial
 * that held it as the trial sweep would. The bell says the number is gone when
 * a trial or an ended plan was giving it up, as after a release. Records
 * ops.carrier_number_missing with the carrier, never the number. No routing
 * or release job calls the carrier for it again: they read active numbers
 * only. Returns false when the number was released already.
 *
 * With `expect`, as the carrier reconciliation passes, the number is marked
 * only while it's still active under the same carrier id, unchanged since
 * `unchangedSince`, given up by a trial or an ended plan, and its business
 * doesn't pay for it now. Otherwise it returns false and changes nothing.
 */
export async function markNumberMissingAtCarrier(
  context: DomainContext,
  input: { businessId: string; phoneNumberId: string; carrier: CarrierId; job: "route" | "release" | "reconcile"; expect?: MissingNumberExpectation; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const held = and(eq(phoneNumbers.id, input.phoneNumberId), eq(phoneNumbers.businessId, input.businessId), inArray(phoneNumbers.status, ["active", "reclaiming"]));
    const number = (await tx.select({ e164: phoneNumbers.e164, reclaimReason: phoneNumbers.reclaimReason, status: phoneNumbers.status, providerPhoneId: phoneNumbers.providerPhoneId, carrier: phoneNumbers.carrier, updatedAt: phoneNumbers.updatedAt }).from(phoneNumbers).where(held).limit(1).for("update"))[0];
    if (!number) return false;
    if (input.expect) {
      const expected = input.expect;
      const unpaid = (UNPAID_RECLAIM_REASONS as readonly (string | null)[]).includes(number.reclaimReason);
      if (number.status !== "active" || number.carrier !== input.carrier || number.providerPhoneId !== expected.providerPhoneId || number.updatedAt >= expected.unchangedSince || !unpaid) return false;
      // A plan that went live without converting the trial yet still pays for the number.
      if (await trialNumberPaidForInTransaction(tx, input.businessId)) return false;
    }
    await tx.update(phoneNumbers)
      .set({ status: "reclaimed", voiceEnabled: false, smsEnabled: false, reclaimScheduledAt: null, reclaimReason: CARRIER_MISSING_REASON, updatedAt: now })
      .where(held);
    const trials = await tx.update(numberTrials)
      .set({ status: "released", updatedAt: now })
      .where(and(eq(numberTrials.businessId, input.businessId), eq(numberTrials.phoneNumberId, input.phoneNumberId), inArray(numberTrials.status, ["active", "ended"])))
      .returning({ id: numberTrials.id });
    if (trials.length) await resolveBusinessNotificationsInTransaction(tx, { businessId: input.businessId, kinds: ["trial_ending"], now });
    if (number.reclaimReason === "trial" || number.reclaimReason === "subscription_ended") {
      await postNumberReleasedInTransaction(tx, { businessId: input.businessId, phoneNumberId: input.phoneNumberId, e164: number.e164, trial: number.reclaimReason === "trial", now });
    }
    await recordProductEventInTransaction(tx, {
      name: "ops.carrier_number_missing",
      distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
      businessId: input.businessId,
      actorType: "worker",
      properties: { carrier: input.carrier, job: input.job },
    });
    return true;
  });
}
