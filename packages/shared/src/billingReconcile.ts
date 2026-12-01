import { billingIntervals, extraNumbersProductId, hasLiveEntitlement, hostedCheckoutPlanSlugs, liveSubscriptionStates } from "./billing";
import { partnerTierForProduct } from "./partnerFeatures";
import { isUuid } from "./publicApi/constants";
import { selfHostedSupportProduct } from "./selfHostedSupport";

/**
 * Compares businesses' billing accounts with their Polar subscriptions. The
 * read-only report (scripts/operations/billing-reconcile-report.ts) prints the
 * result, and the worker's daily billing sync applies its changes.
 */

/** A Polar subscription as the report reads it: the customer's ids and string metadata, never their name or email. */
export type PolarSubscriptionSnapshot = {
  id: string;
  status: string;
  productId: string | null;
  customerId: string | null;
  customerExternalId: string | null;
  customerMetadata: Record<string, string>;
  currentPeriodEnd: string | null;
  startedAt: string | null;
  endedAt: string | null;
  endsAt: string | null;
  modifiedAt: string | null;
  cancelAtPeriodEnd: boolean;
};

export type PolarSubscriptionPage = { items: PolarSubscriptionSnapshot[]; totalCount: number; maxPage: number };

export type AppBillingAccount = {
  source: string;
  customerId: string | null;
  subscriptionId: string | null;
  plan: string | null;
  subscriptionState: string | null;
  currentPeriodEnd: Date | null;
  /** The host keeps this plan by hand, so neither webhooks nor the sync change it. */
  keptByHand: boolean;
};

/** A business and its billing account, if it has one. */
export type AppBusiness = { businessId: string; legacyId: string | null; account: AppBillingAccount | null };

/** How the report tied a Polar subscription to a business. */
export type MatchMethod = "uuid" | "metadata" | "legacy id" | "polar customer id" | "none";

export const mismatchReasons = [
  "ended in Polar but live in app",
  "live in Polar but not in app",
  "past_due in Polar",
  "plan differs",
  "status differs",
  "period end differs",
  "subscription differs",
  "several live Polar subscriptions",
  "webhooks can't resolve this customer",
  "no app business for Polar customer",
  "no billing account in app",
  "live in app but no Polar subscription",
] as const;
export type MismatchReason = (typeof mismatchReasons)[number];

/** Why the sync leaves a business alone even though it differs from Polar. */
export type SyncSkip = "managed plan" | "plan kept by hand";

/** What the sync writes to a business's account: Polar's subscription as a webhook would carry it. */
export type BillingSyncChange = {
  subscriptionId: string;
  state: string;
  /** Null keeps the stored plan, as when the subscription ended. */
  plan: string | null;
  billingInterval: string | null;
  periodEnd: string | null;
  endsAt: string | null;
  modifiedAt: string | null;
  cancelAtPeriodEnd: boolean;
};

export type MismatchRow = {
  businessId: string | null;
  app: { source: string; plan: string | null; status: string | null; periodEnd: string | null } | null;
  polar: { subscriptionId: string; product: string; status: string; periodEnd: string | null; endedAt: string | null } | null;
  match: MatchMethod;
  reasons: MismatchReason[];
  /** The change the sync makes, or null when it leaves the account alone. */
  change: BillingSyncChange | null;
  skipped?: SyncSkip;
};

export type ReconcileReport = {
  summary: { polarSubscriptions: number; skipped: { support: number; extraNumbers: number; partner: number }; businessesWithBillingAccount: number; mismatches: number; changes: number };
  rows: MismatchRow[];
};

/** The one call the report makes to Polar. */
export type SubscriptionPages = { listSubscriptions(input: { page: number; limit?: number }): Promise<PolarSubscriptionPage> };

const MAX_PAGES = 1_000;
const MANAGED_SOURCE = "managed";
// Polar and the database round timestamps differently.
const PERIOD_END_TOLERANCE_MS = 60_000;

/** Every subscription, page by page, until Polar's last page. */
export async function readAllSubscriptions(reader: SubscriptionPages, limit = 100): Promise<PolarSubscriptionSnapshot[]> {
  const seen = new Map<string, PolarSubscriptionSnapshot>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await reader.listSubscriptions({ page, limit });
    for (const item of result.items) seen.set(item.id, item);
    if (result.items.length === 0 || page >= result.maxPage) return [...seen.values()];
  }
  throw new Error(`Polar returned more than ${MAX_PAGES} pages of subscriptions; stopping.`);
}

type Reference = { value: string; from: "external_id" | "metadata" };

// A customer reference is business:<id>, partner:<id>, or a bare id.
function customerReferences(subscription: PolarSubscriptionSnapshot): { business: Reference[]; partner: boolean } {
  const raw: Reference[] = [];
  if (subscription.customerExternalId) raw.push({ value: subscription.customerExternalId, from: "external_id" });
  for (const key of ["externalCustomerId", "businessId"]) {
    const value = subscription.customerMetadata[key];
    if (value) raw.push({ value, from: "metadata" });
  }
  const business: Reference[] = [];
  let partner = false;
  for (const reference of raw) {
    if (reference.value.startsWith("partner:")) partner = true;
    else business.push({ ...reference, value: reference.value.startsWith("business:") ? reference.value.slice("business:".length) : reference.value });
  }
  return { business, partner: partner && business.length === 0 };
}

function planProducts(env: Record<string, string | undefined>): Map<string, { plan: string; interval: string }> {
  const products = new Map<string, { plan: string; interval: string }>();
  for (const plan of hostedCheckoutPlanSlugs) {
    for (const interval of billingIntervals) {
      const id = env[`POLAR_${plan.toUpperCase()}_${interval.toUpperCase()}_PRODUCT_ID`]?.trim();
      if (id) products.set(id, { plan, interval });
    }
  }
  return products;
}

const isLive = (status: string | null | undefined) => (liveSubscriptionStates as readonly string[]).includes(status ?? "");
const isoTime = (value: Date | null) => value === null ? null : value.toISOString();

function latest(subscriptions: PolarSubscriptionSnapshot[]): PolarSubscriptionSnapshot | undefined {
  return [...subscriptions].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))[0];
}

/**
 * What the sync changes for a business that differs from Polar. A live
 * subscription sets its plan, status and period end. Past due is live, so the
 * paid plan stays while Polar retries the charge. The plan ends only once Polar
 * cancels or revokes the subscription the account stores; other states that
 * aren't live, such as unpaid or paused, are reported and left alone.
 */
function syncChange(subscription: PolarSubscriptionSnapshot, account: AppBillingAccount, plan: { plan: string; interval: string } | undefined, reasons: MismatchReason[]): BillingSyncChange | null {
  if (reasons.includes("several live Polar subscriptions")) return null;
  const base = { subscriptionId: subscription.id, state: subscription.status, periodEnd: subscription.currentPeriodEnd, endsAt: subscription.endsAt, modifiedAt: subscription.modifiedAt, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd };
  if (isLive(subscription.status)) {
    const differs = reasons.some((reason) => reason === "live in Polar but not in app" || reason === "plan differs" || reason === "status differs" || reason === "period end differs");
    return plan && differs ? { ...base, plan: plan.plan, billingInterval: plan.interval } : null;
  }
  const ended = subscription.status === "canceled" || subscription.endedAt !== null;
  const ownSubscription = !account.subscriptionId || account.subscriptionId === subscription.id;
  return ended && ownSubscription && hasLiveEntitlement(account) ? { ...base, plan: null, billingInterval: null } : null;
}

/** Compares Polar with the app. Pure, so tests can feed it fake rows. */
export function buildReconcileReport(input: { subscriptions: PolarSubscriptionSnapshot[]; businesses: AppBusiness[]; env: Record<string, string | undefined> }): ReconcileReport {
  const products = planProducts(input.env);
  const addonProduct = extraNumbersProductId(input.env);
  const byId = new Map(input.businesses.map((business) => [business.businessId, business]));
  const byLegacyId = new Map(input.businesses.flatMap((business) => business.legacyId ? [[business.legacyId, business] as const] : []));
  const byCustomerId = new Map(input.businesses.flatMap((business) => business.account?.customerId ? [[business.account.customerId, business] as const] : []));
  const skipped = { support: 0, extraNumbers: 0, partner: 0 };
  const matched = new Map<string, { subscription: PolarSubscriptionSnapshot; match: MatchMethod }[]>();
  const rows: MismatchRow[] = [];

  const polarColumns = (subscription: PolarSubscriptionSnapshot): NonNullable<MismatchRow["polar"]> => ({
    subscriptionId: subscription.id,
    product: (subscription.productId && products.get(subscription.productId)?.plan) ?? subscription.productId ?? "unknown product",
    status: subscription.status,
    periodEnd: subscription.currentPeriodEnd,
    endedAt: subscription.endedAt,
  });
  const appColumns = (account: AppBillingAccount | null): MismatchRow["app"] => account && { source: account.source, plan: account.plan, status: account.subscriptionState, periodEnd: isoTime(account.currentPeriodEnd) };

  for (const subscription of input.subscriptions) {
    if (selfHostedSupportProduct(subscription.productId)) { skipped.support += 1; continue; }
    if (addonProduct && subscription.productId === addonProduct) { skipped.extraNumbers += 1; continue; }
    const references = customerReferences(subscription);
    if (references.partner || partnerTierForProduct(input.env, subscription.productId)) { skipped.partner += 1; continue; }
    let business: AppBusiness | undefined;
    let match: MatchMethod = "none";
    for (const reference of references.business) {
      const found = isUuid(reference.value) ? byId.get(reference.value) : undefined;
      if (found) { business = found; match = reference.from === "external_id" ? "uuid" : "metadata"; break; }
    }
    if (!business) {
      for (const reference of references.business) {
        const found = byLegacyId.get(reference.value);
        if (found) { business = found; match = "legacy id"; break; }
      }
    }
    if (!business && subscription.customerId) {
      business = byCustomerId.get(subscription.customerId);
      if (business) match = "polar customer id";
    }
    if (!business) {
      rows.push({ businessId: null, app: null, polar: polarColumns(subscription), match: "none", reasons: ["no app business for Polar customer"], change: null });
      continue;
    }
    const list = matched.get(business.businessId) ?? [];
    list.push({ subscription, match });
    matched.set(business.businessId, list);
  }

  for (const business of input.businesses) {
    const account = business.account;
    const candidates = matched.get(business.businessId) ?? [];
    if (!account && candidates.length === 0) continue;
    const subscriptions = candidates.map((candidate) => candidate.subscription);
    const live = subscriptions.filter((subscription) => isLive(subscription.status));
    // The subscription that should set the plan: a live one, else the one the account stores, else the newest.
    const chosen = latest(live) ?? subscriptions.find((subscription) => subscription.id === account?.subscriptionId) ?? latest(subscriptions);
    const match = candidates.find((candidate) => candidate.subscription === chosen)?.match ?? "none";
    const reasons: MismatchReason[] = [];
    const appLive = hasLiveEntitlement(account);
    if (!account) {
      reasons.push("no billing account in app");
    } else if (!chosen) {
      if (appLive && account.source !== MANAGED_SOURCE) reasons.push("live in app but no Polar subscription");
    } else {
      const polarLive = isLive(chosen.status);
      // An operator sets a managed plan by hand, and reconcile leaves it alone unless Polar holds a live plan.
      const managedAndEnded = account.source === MANAGED_SOURCE && !polarLive;
      if (!managedAndEnded) {
        if (!polarLive && appLive) reasons.push("ended in Polar but live in app");
        if (polarLive && !appLive) reasons.push("live in Polar but not in app");
        if (chosen.status === "past_due") reasons.push("past_due in Polar");
        if (polarLive && appLive) {
          const polarPlan = chosen.productId ? products.get(chosen.productId)?.plan : undefined;
          if (polarPlan && polarPlan !== account.plan) reasons.push("plan differs");
          if (account.subscriptionState !== chosen.status) reasons.push("status differs");
          const appEnd = account.currentPeriodEnd?.valueOf();
          const polarEnd = chosen.currentPeriodEnd ? new Date(chosen.currentPeriodEnd).valueOf() : undefined;
          if (appEnd !== polarEnd && (appEnd === undefined || polarEnd === undefined || Math.abs(appEnd - polarEnd) > PERIOD_END_TOLERANCE_MS)) reasons.push("period end differs");
        }
        if (account.subscriptionId && account.subscriptionId !== chosen.id) reasons.push("subscription differs");
        if (live.length > 1) reasons.push("several live Polar subscriptions");
        // Webhooks resolve a legacy id unless POLAR_ACCEPT_LEGACY_BUSINESS_IDS is false, but never a Polar customer id alone.
        if (polarLive && match === "polar customer id") reasons.push("webhooks can't resolve this customer");
      }
    }
    // A plan kept by hand is always listed, as skipped, so the report shows the sync passed it over.
    const skip: SyncSkip | undefined = account?.keptByHand ? "plan kept by hand" : account?.source === MANAGED_SOURCE ? "managed plan" : undefined;
    if (reasons.length === 0 && skip !== "plan kept by hand") continue;
    const change = account && chosen && !skip ? syncChange(chosen, account, chosen.productId ? products.get(chosen.productId) : undefined, reasons) : null;
    rows.push({ businessId: business.businessId, app: appColumns(account), polar: chosen ? polarColumns(chosen) : null, match, reasons, change, ...(skip ? { skipped: skip } : {}) });
  }

  return {
    summary: {
      polarSubscriptions: input.subscriptions.length,
      skipped,
      businessesWithBillingAccount: input.businesses.filter((business) => business.account).length,
      mismatches: rows.filter((row) => row.reasons.length > 0).length,
      changes: rows.filter((row) => row.change).length,
    },
    rows,
  };
}
