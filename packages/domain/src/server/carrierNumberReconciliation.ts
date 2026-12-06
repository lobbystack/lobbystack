import { and, eq, isNotNull } from "drizzle-orm";

import { businesses, phoneNumbers, withBusinessTransaction, withDispatcherTransaction, type Database } from "@lobbystack/db";
import type { CarrierId, NumberInventory } from "@lobbystack/providers/telephony/types";

import { markNumberMissingAtCarrier, UNPAID_RECLAIM_REASONS } from "./carrierMissingNumber";
import type { DomainContext } from "./context";

/**
 * Why a reconciliation run changed nothing. account_unconfirmed: the
 * credentials' account didn't answer for the resource this deployment set
 * up. list_failed: the carrier's list failed or didn't add up.
 * count_mismatch: the list's length differs from the total the carrier
 * reported. nothing_held: no active number of ours is on this carrier.
 * no_overlap: none of our numbers is in the list, so the list may be another
 * account's.
 */
export type CarrierReconciliationSkip = "account_unconfirmed" | "list_failed" | "count_mismatch" | "nothing_held" | "no_overlap";

export type CarrierReconciliation = {
  carrier: CarrierId;
  skipped: CarrierReconciliationSkip | null;
  /** Numbers on the carrier account. */
  listed: number;
  /** Our active numbers on this carrier, the shared sender left out. */
  held: number;
  markedMissing: number;
  /** Numbers of ours the carrier didn't list that the run left as they were, such as ones a plan pays for. */
  reportedNotChanged: number;
  /** The rows behind reportedNotChanged, for the server log. */
  unchanged: Array<{ businessId: string; phoneNumberId: string }>;
  /** The carrier's error behind account_unconfirmed or list_failed, for the server log. */
  error?: string;
};

type HeldNumber = { businessId: string; phoneNumberId: string; providerPhoneId: string; reclaimReason: string | null; updatedAt: Date };

/** Every business's id, read as the dispatcher, the one role that sees them all. */
export async function listAllBusinessIds(dispatcher: Database): Promise<string[]> {
  return (await withDispatcherTransaction(dispatcher, async (tx) => await tx.select({ id: businesses.id }).from(businesses))).map((row) => row.id);
}

/**
 * Our active numbers on the carrier, in every business. Each business's
 * numbers are read as the worker, in its business, as the billing sync reads
 * billing accounts. Leaves out the shared sender, which every hosted business
 * texts from and no job releases.
 */
async function readHeldNumbers(context: DomainContext, input: { businessIds: string[]; carrier: CarrierId; sharedSender: string | null }): Promise<HeldNumber[]> {
  const held: HeldNumber[] = [];
  for (const businessId of input.businessIds) {
    const rows = await withBusinessTransaction(context.db, { businessId, actorType: "worker" }, async (tx) => await tx
      .select({ phoneNumberId: phoneNumbers.id, providerPhoneId: phoneNumbers.providerPhoneId, e164: phoneNumbers.e164, reclaimReason: phoneNumbers.reclaimReason, updatedAt: phoneNumbers.updatedAt })
      .from(phoneNumbers)
      .where(and(eq(phoneNumbers.businessId, businessId), eq(phoneNumbers.carrier, input.carrier), eq(phoneNumbers.status, "active"), isNotNull(phoneNumbers.providerPhoneId))));
    for (const row of rows) {
      if (!row.providerPhoneId || (input.sharedSender && row.e164 === input.sharedSender)) continue;
      held.push({ businessId, phoneNumberId: row.phoneNumberId, providerPhoneId: row.providerPhoneId, reclaimReason: row.reclaimReason, updatedAt: row.updatedAt });
    }
  }
  return held;
}

const RECENT_CHANGE_MARGIN_MS = 10 * 60_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Compares our active numbers on one carrier with the numbers the carrier
 * account has, and marks released the ones it no longer has that a trial or
 * an ended plan was giving up, as markNumberMissingAtCarrier does when a
 * release or routing job finds one. It never buys, releases or changes
 * anything at the carrier.
 *
 * It acts only when the account answers for the resource the deployment set
 * up, the list adds up to the carrier's total, and at least one of our
 * numbers is in it. It matches on the carrier's id alone, since a number's
 * E.164 can come back after a release. A number the carrier didn't list that
 * a plan pays for is counted in reportedNotChanged and left as it is. One
 * changed in the ten minutes before the list was read, or since, waits for
 * the next run.
 */
export async function reconcileCarrierNumbers(
  context: DomainContext,
  input: { carrier: CarrierId; inventory: Pick<NumberInventory, "confirmAccount" | "listOwnedPhoneNumbers">; listBusinesses: () => Promise<string[]>; sharedSender?: string | null; now?: () => Date },
): Promise<CarrierReconciliation> {
  const now = input.now ?? (() => new Date());
  const result: CarrierReconciliation = { carrier: input.carrier, skipped: null, listed: 0, held: 0, markedMissing: 0, reportedNotChanged: 0, unchanged: [] };
  try {
    await input.inventory.confirmAccount();
  } catch (error) {
    return { ...result, skipped: "account_unconfirmed", error: message(error) };
  }
  // Ten minutes early, so a number bought just before the list, on a server whose clock runs behind, waits for the next run.
  const settledBefore = new Date(now().getTime() - RECENT_CHANGE_MARGIN_MS);
  let owned: Awaited<ReturnType<NumberInventory["listOwnedPhoneNumbers"]>>;
  try {
    owned = await input.inventory.listOwnedPhoneNumbers();
  } catch (error) {
    return { ...result, skipped: "list_failed", error: message(error) };
  }
  result.listed = owned.numbers.length;
  if (owned.reportedTotal !== null && owned.reportedTotal !== owned.numbers.length) return { ...result, skipped: "count_mismatch" };
  const listed = new Set(owned.numbers.map((number) => number.providerPhoneId));

  const held = await readHeldNumbers(context, { businessIds: await input.listBusinesses(), carrier: input.carrier, sharedSender: input.sharedSender ?? null });
  result.held = held.length;
  if (!held.length) return { ...result, skipped: "nothing_held" };
  if (!held.some((number) => listed.has(number.providerPhoneId))) return { ...result, skipped: "no_overlap" };

  // A number changed after the list started may have been bought after it, so the next run looks at it.
  const missing = held.filter((number) => !listed.has(number.providerPhoneId) && number.updatedAt < settledBefore);
  for (const number of missing) {
    const unpaid = (UNPAID_RECLAIM_REASONS as readonly (string | null)[]).includes(number.reclaimReason);
    const marked = unpaid && await markNumberMissingAtCarrier(context, {
      businessId: number.businessId,
      phoneNumberId: number.phoneNumberId,
      carrier: input.carrier,
      job: "reconcile",
      expect: { providerPhoneId: number.providerPhoneId, unchangedSince: settledBefore },
    });
    if (marked) result.markedMissing += 1;
    else result.unchanged.push({ businessId: number.businessId, phoneNumberId: number.phoneNumberId });
  }
  result.reportedNotChanged = result.unchanged.length;
  return result;
}
