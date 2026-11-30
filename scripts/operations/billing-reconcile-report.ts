import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { billingAccounts, businesses, createDatabaseClient, type Database } from "@lobbystack/db";
import { PolarSubscriptionReader, type PolarSubscriptionPage, type PolarSubscriptionSnapshot } from "@lobbystack/providers";
import { billingIntervals, extraNumbersProductId, hasLiveEntitlement, hostedCheckoutPlanSlugs, isUuid, liveSubscriptionStates, partnerTierForProduct, selfHostedSupportProduct } from "@lobbystack/shared";
import { eq } from "drizzle-orm";

/**
 * Lists every place where a business's billing account and its Polar
 * subscription disagree. It only reads: the database through the read-only
 * lobbystack_finance_export role inside a read-only transaction, and Polar
 * through PolarSubscriptionReader, which has no write methods. It changes no
 * plan; fixing a row is a separate, deliberate step.
 */

function printUsage(): void {
  console.log(`Usage:
  pnpm billing:reconcile-report
  pnpm billing:reconcile-report --json

Reads every Polar subscription and every business's billing account, and
prints one row for each business or subscription where they disagree. It
writes nothing to the database or to Polar.

Required env:
  LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL, or DATABASE_URL with LOBBYSTACK_FINANCE_EXPORT_PASSWORD
  POLAR_ACCESS_TOKEN (a token with subscriptions:read is enough)
  POLAR_ORGANIZATION_ID
Optional env:
  POLAR_API_BASE_URL, for the sandbox
  POLAR_{STARTER,PRO}_{MONTHLY,ANNUAL}_PRODUCT_ID, to compare plans
  POLAR_EXTRA_NUMBERS_PRODUCT_ID and POLAR_PARTNER_*_PRODUCT_ID, to skip those subscriptions
`);
}

export type AppBillingAccount = {
  source: string;
  customerId: string | null;
  subscriptionId: string | null;
  plan: string | null;
  subscriptionState: string | null;
  currentPeriodEnd: Date | null;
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

export type MismatchRow = {
  businessId: string | null;
  app: { source: string; plan: string | null; status: string | null; periodEnd: string | null } | null;
  polar: { subscriptionId: string; product: string; status: string; periodEnd: string | null; endedAt: string | null } | null;
  match: MatchMethod;
  reasons: MismatchReason[];
};

export type ReconcileReport = {
  summary: { polarSubscriptions: number; skipped: { support: number; extraNumbers: number; partner: number }; businessesWithBillingAccount: number; mismatches: number };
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

/** Every business and its billing account, read in a read-only transaction. */
export async function readAppBusinesses(db: Pick<Database, "transaction">): Promise<AppBusiness[]> {
  const rows = await db.transaction(async (tx) => tx
    .select({
      businessId: businesses.id,
      legacyId: businesses.legacyConvexId,
      accountId: billingAccounts.id,
      source: billingAccounts.source,
      customerId: billingAccounts.customerId,
      subscriptionId: billingAccounts.subscriptionId,
      plan: billingAccounts.plan,
      subscriptionState: billingAccounts.subscriptionState,
      currentPeriodEnd: billingAccounts.currentPeriodEnd,
    })
    .from(businesses)
    .leftJoin(billingAccounts, eq(billingAccounts.businessId, businesses.id)), { accessMode: "read only" });
  return rows.map((row) => ({
    businessId: row.businessId,
    legacyId: row.legacyId ?? null,
    account: row.accountId === null ? null : {
      source: row.source ?? "polar",
      customerId: row.customerId ?? null,
      subscriptionId: row.subscriptionId ?? null,
      plan: row.plan ?? null,
      subscriptionState: row.subscriptionState ?? null,
      currentPeriodEnd: row.currentPeriodEnd ?? null,
    },
  }));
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

function planProducts(env: Record<string, string | undefined>): Map<string, string> {
  const products = new Map<string, string>();
  for (const plan of hostedCheckoutPlanSlugs) {
    for (const interval of billingIntervals) {
      const id = env[`POLAR_${plan.toUpperCase()}_${interval.toUpperCase()}_PRODUCT_ID`]?.trim();
      if (id) products.set(id, plan);
    }
  }
  return products;
}

const isLive = (status: string | null | undefined) => (liveSubscriptionStates as readonly string[]).includes(status ?? "");
const isoTime = (value: Date | null) => value === null ? null : value.toISOString();

function latest(subscriptions: PolarSubscriptionSnapshot[]): PolarSubscriptionSnapshot | undefined {
  return [...subscriptions].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))[0];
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
    product: (subscription.productId && products.get(subscription.productId)) ?? subscription.productId ?? "unknown product",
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
      rows.push({ businessId: null, app: null, polar: polarColumns(subscription), match: "none", reasons: ["no app business for Polar customer"] });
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
          const polarPlan = chosen.productId ? products.get(chosen.productId) : undefined;
          if (polarPlan && polarPlan !== account.plan) reasons.push("plan differs");
          if (account.subscriptionState !== chosen.status) reasons.push("status differs");
          const appEnd = account.currentPeriodEnd?.valueOf();
          const polarEnd = chosen.currentPeriodEnd ? new Date(chosen.currentPeriodEnd).valueOf() : undefined;
          if (appEnd !== polarEnd && (appEnd === undefined || polarEnd === undefined || Math.abs(appEnd - polarEnd) > PERIOD_END_TOLERANCE_MS)) reasons.push("period end differs");
        }
        if (account.subscriptionId && account.subscriptionId !== chosen.id) reasons.push("subscription differs");
        if (live.length > 1) reasons.push("several live Polar subscriptions");
        if (polarLive && (match === "legacy id" || match === "polar customer id")) reasons.push("webhooks can't resolve this customer");
      }
    }
    if (reasons.length > 0) rows.push({ businessId: business.businessId, app: appColumns(account), polar: chosen ? polarColumns(chosen) : null, match, reasons });
  }

  return {
    summary: {
      polarSubscriptions: input.subscriptions.length,
      skipped,
      businessesWithBillingAccount: input.businesses.filter((business) => business.account).length,
      mismatches: rows.length,
    },
    rows,
  };
}

const date = (value: string | null | undefined) => value ? value.slice(0, 10) : "-";

/** The report as a plain-text table. */
export function formatReportTable(report: ReconcileReport): string {
  const header = ["business", "app plan", "app status", "app period end", "polar subscription", "polar product", "polar status", "polar period end", "polar ended", "matched by", "reasons"];
  const lines = report.rows.map((row) => [
    row.businessId ?? "-",
    row.app?.plan ?? "-",
    row.app?.status ?? "-",
    date(row.app?.periodEnd),
    row.polar?.subscriptionId ?? "-",
    row.polar?.product ?? "-",
    row.polar?.status ?? "-",
    date(row.polar?.periodEnd),
    date(row.polar?.endedAt),
    row.match,
    row.reasons.join("; "),
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...lines.map((line) => line[column]!.length)));
  const render = (cells: string[]) => cells.map((cell, column) => column === cells.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ");
  const { summary } = report;
  const footer = `Mismatches: ${summary.mismatches}. Polar subscriptions read: ${summary.polarSubscriptions}, skipped: ${summary.skipped.support} support, ${summary.skipped.extraNumbers} extra numbers, ${summary.skipped.partner} partner. Billing accounts read: ${summary.businessesWithBillingAccount}.`;
  if (lines.length === 0) return footer;
  return [render(header), ...lines.map(render), "", footer].join("\n");
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required. Run with --help for the full list.`);
  return value;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({ args: argv, strict: true, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    printUsage();
    return;
  }
  // Without one of these, the client would fall back to DATABASE_URL's own user.
  if (!process.env.LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL && !process.env.LOBBYSTACK_FINANCE_EXPORT_PASSWORD) {
    throw new Error("Set LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL or LOBBYSTACK_FINANCE_EXPORT_PASSWORD, so the report reads through the read-only role.");
  }
  const reader = new PolarSubscriptionReader({
    accessToken: requireEnv("POLAR_ACCESS_TOKEN"),
    organizationId: requireEnv("POLAR_ORGANIZATION_ID"),
    ...(process.env.POLAR_API_BASE_URL ? { baseUrl: process.env.POLAR_API_BASE_URL } : {}),
  });
  const database = createDatabaseClient("lobbystack_finance_export");
  try {
    const [subscriptions, appBusinesses] = await Promise.all([readAllSubscriptions(reader), readAppBusinesses(database.db)]);
    const report = buildReconcileReport({ subscriptions, businesses: appBusinesses, env: process.env });
    console.log(values.json ? JSON.stringify(report, null, 2) : formatReportTable(report));
  } finally {
    await database.pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
