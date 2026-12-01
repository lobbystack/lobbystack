import { eq } from "drizzle-orm";
import { billingAccounts, businesses, providerEvents, withBusinessTransaction, withDispatcherTransaction, type Database } from "@lobbystack/db";
import { buildReconcileReport, readAllSubscriptions, type AppBusiness, type BillingSyncChange, type ReconcileReport, type SubscriptionPages } from "@lobbystack/shared";
import { reconcileBillingProviderEvent } from "./billing";
import type { DomainContext } from "./context";

/**
 * `report` lists what the sync would change and writes nothing; `apply` writes
 * Polar's subscription state to each account through the webhook's reconcile.
 */
export type BillingSyncMode = "report" | "apply";

/**
 * The daily billing sync's mode. It reports until its first production runs
 * have been read; flip it to "apply" in a later change.
 */
export const BILLING_SYNC_MODE: BillingSyncMode = "report";

export type BillingSyncResult = { mode: BillingSyncMode; report: ReconcileReport; applied: number };

/** Every business and its billing account. The dispatcher lists businesses; each account is read as the worker, in its business. */
async function readSyncBusinesses(context: DomainContext, dispatcher: Database): Promise<AppBusiness[]> {
  const list = await withDispatcherTransaction(dispatcher, async (tx) => await tx.select({ id: businesses.id, legacyId: businesses.legacyConvexId }).from(businesses));
  const result: AppBusiness[] = [];
  for (const business of list) {
    const account = await withBusinessTransaction(context.db, { businessId: business.id, actorType: "worker" }, async (tx) => (await tx.select({
      source: billingAccounts.source,
      customerId: billingAccounts.customerId,
      subscriptionId: billingAccounts.subscriptionId,
      plan: billingAccounts.plan,
      subscriptionState: billingAccounts.subscriptionState,
      currentPeriodEnd: billingAccounts.currentPeriodEnd,
      keptByHand: billingAccounts.planKeptByHand,
    }).from(billingAccounts).where(eq(billingAccounts.businessId, business.id)).limit(1))[0]);
    result.push({ businessId: business.id, legacyId: business.legacyId ?? null, account: account ?? null });
  }
  return result;
}

/**
 * Applies one change as a Polar webhook would: it stores the subscription's
 * snapshot as a provider event and reconciles it, so the plan, the numbers,
 * the bell and a newer webhook's precedence all work as they do for Polar's
 * own events. A snapshot already stored isn't applied twice.
 */
export async function applyBillingSyncChange(context: DomainContext, input: { businessId: string; change: BillingSyncChange }): Promise<boolean> {
  const { change } = input;
  const modifiedAt = change.modifiedAt ? new Date(change.modifiedAt) : null;
  const payload = {
    source: "billing_sync",
    subscriptionId: change.subscriptionId,
    status: change.state,
    subscriptionState: change.state,
    ...(change.plan ? { plan: change.plan } : {}),
    ...(change.billingInterval ? { billingInterval: change.billingInterval } : {}),
    ...(change.periodEnd ? { currentPeriodEnd: change.periodEnd } : {}),
    ...(change.endsAt ? { ends_at: change.endsAt } : {}),
    cancel_at_period_end: change.cancelAtPeriodEnd,
    ...(modifiedAt && !Number.isNaN(modifiedAt.valueOf()) ? { subscriptionModifiedAt: modifiedAt.toISOString() } : {}),
  };
  const providerEventId = `billing-sync:${change.subscriptionId}:${change.modifiedAt ?? "unknown"}:${change.state}`;
  const storedId = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => (await tx.insert(providerEvents)
    .values({ provider: "polar", providerEventId, eventType: "subscription.updated", businessId: input.businessId, payload })
    .onConflictDoNothing()
    .returning({ id: providerEvents.id }))[0]?.id);
  if (!storedId) return false;
  await reconcileBillingProviderEvent(context, { businessId: input.businessId, providerEventId: storedId });
  return true;
}

/**
 * Compares every business's billing account with Polar and, in apply mode,
 * applies each change. Managed plans and plans kept by hand are listed as
 * skipped and never changed. One business's failure doesn't stop the others;
 * the run fails at the end so the job retries, and applied changes don't repeat.
 */
export async function syncPolarBilling(
  context: DomainContext,
  input: { dispatcher: Database; polar: SubscriptionPages; env: Record<string, string | undefined>; mode?: BillingSyncMode },
): Promise<BillingSyncResult> {
  const mode = input.mode ?? BILLING_SYNC_MODE;
  const [subscriptions, appBusinesses] = await Promise.all([readAllSubscriptions(input.polar), readSyncBusinesses(context, input.dispatcher)]);
  const report = buildReconcileReport({ subscriptions, businesses: appBusinesses, env: input.env });
  let applied = 0;
  const failures: unknown[] = [];
  if (mode === "apply") {
    for (const row of report.rows) {
      if (!row.change || !row.businessId || row.skipped) continue;
      try {
        if (await applyBillingSyncChange(context, { businessId: row.businessId, change: row.change })) applied += 1;
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `The billing sync applied ${applied} changes and failed ${failures.length}.`);
  return { mode, report, applied };
}
