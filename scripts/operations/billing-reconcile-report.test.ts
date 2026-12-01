import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lobbystack/db", async () => ({ ...(await import("../../packages/db/src/schema/index")), createDatabaseClient: vi.fn() }));
vi.mock("@lobbystack/providers", async () => await import("../../packages/providers/src/polar/polarBilling"));
vi.mock("@lobbystack/shared", async () => await import("../../packages/shared/src/index"));

import { buildReconcileReport, mismatchReasons, readAllSubscriptions, selfHostedSupportCatalog, type AppBillingAccount, type AppBusiness, type MismatchReason, type PolarSubscriptionSnapshot, type ReconcileReport } from "@lobbystack/shared";

import { formatReportTable, readAppBusinesses } from "./billing-reconcile-report";

// Made-up ids throughout.
const businessA = "11111111-1111-4111-8111-111111111111";
const businessB = "22222222-2222-4222-8222-222222222222";
const env = { POLAR_PRO_MONTHLY_PRODUCT_ID: "prod-pro", POLAR_STARTER_MONTHLY_PRODUCT_ID: "prod-starter", POLAR_EXTRA_NUMBERS_PRODUCT_ID: "prod-numbers", POLAR_PARTNER_SCALE_MONTHLY_PRODUCT_ID: "prod-scale" };

function subscription(overrides: Partial<PolarSubscriptionSnapshot> = {}): PolarSubscriptionSnapshot {
  return { id: "sub-1", status: "active", productId: "prod-pro", customerId: "cust-1", customerExternalId: `business:${businessA}`, customerMetadata: {}, currentPeriodEnd: "2026-12-12T00:00:00.000Z", startedAt: "2026-01-12T00:00:00.000Z", endedAt: null, endsAt: null, modifiedAt: "2026-11-12T00:00:00.000Z", cancelAtPeriodEnd: false, ...overrides };
}

function account(overrides: Partial<AppBillingAccount> = {}): AppBillingAccount {
  return { source: "polar", customerId: "cust-1", subscriptionId: "sub-1", plan: "pro", subscriptionState: "active", currentPeriodEnd: new Date("2026-12-12T00:00:00.000Z"), keptByHand: false, ...overrides };
}

function business(overrides: Partial<AppBusiness> = {}): AppBusiness {
  return { businessId: businessA, legacyId: "legacy-a", account: account(), ...overrides };
}

function report(subscriptions: PolarSubscriptionSnapshot[], businesses: AppBusiness[]): ReconcileReport {
  return buildReconcileReport({ subscriptions, businesses, env });
}

const reasons = (result: ReconcileReport) => result.rows.map((row) => row.reasons);

describe("buildReconcileReport", () => {
  it("reports nothing when Polar and the app agree", () => {
    const result = report([subscription()], [business()]);
    expect(result.rows).toEqual([]);
    expect(result.summary).toEqual({ polarSubscriptions: 1, skipped: { support: 0, extraNumbers: 0, partner: 0 }, businessesWithBillingAccount: 1, mismatches: 0, changes: 0 });
  });

  it("flags a subscription that ended in Polar while the app still holds the paid plan", () => {
    const ended = subscription({ status: "canceled", currentPeriodEnd: "2026-09-12T00:00:00.000Z", endedAt: "2026-09-12T00:00:00.000Z" });
    const result = report([ended], [business({ account: account({ currentPeriodEnd: new Date("2026-06-12T00:00:00.000Z") }) })]);
    expect(result.rows).toEqual([{
      businessId: businessA,
      app: { source: "polar", plan: "pro", status: "active", periodEnd: "2026-06-12T00:00:00.000Z" },
      polar: { subscriptionId: "sub-1", product: "pro", status: "canceled", periodEnd: "2026-09-12T00:00:00.000Z", endedAt: "2026-09-12T00:00:00.000Z" },
      match: "uuid",
      reasons: ["ended in Polar but live in app"],
      change: { subscriptionId: "sub-1", state: "canceled", plan: null, billingInterval: null, periodEnd: "2026-09-12T00:00:00.000Z", endsAt: null, modifiedAt: "2026-11-12T00:00:00.000Z", cancelAtPeriodEnd: false },
    }]);
  });

  it("flags past_due in Polar even though the app keeps the plan", () => {
    expect(reasons(report([subscription({ status: "past_due" })], [business()]))).toEqual([["past_due in Polar", "status differs"]]);
    expect(reasons(report([subscription({ status: "past_due" })], [business({ account: account({ subscriptionState: "past_due" }) })]))).toEqual([["past_due in Polar"]]);
  });

  it("flags a live Polar subscription the app doesn't apply", () => {
    expect(reasons(report([subscription()], [business({ account: account({ plan: "free_cloud", subscriptionState: "canceled" }) })]))).toEqual([["live in Polar but not in app"]]);
  });

  it("flags a different plan, status, period end and subscription", () => {
    const polar = subscription({ id: "sub-2", productId: "prod-starter", status: "trialing", currentPeriodEnd: "2027-01-12T00:00:00.000Z" });
    expect(reasons(report([polar], [business()]))).toEqual([["plan differs", "status differs", "period end differs", "subscription differs"]]);
  });

  it("ignores a period end that differs by under a minute", () => {
    expect(report([subscription({ currentPeriodEnd: "2026-12-12T00:00:30.000Z" })], [business()]).rows).toEqual([]);
  });

  it("flags two live plan subscriptions for one business", () => {
    const result = report([subscription(), subscription({ id: "sub-2", startedAt: "2026-02-12T00:00:00.000Z" })], [business()]);
    expect(result.rows[0]?.polar?.subscriptionId).toBe("sub-2");
    expect(reasons(result)).toEqual([["subscription differs", "several live Polar subscriptions"]]);
  });

  it("lists a Polar customer that names no business in the app", () => {
    const result = report([subscription({ customerExternalId: "business:legacy-unknown", customerId: "cust-unknown" })], []);
    expect(result.rows).toEqual([{ businessId: null, app: null, polar: expect.objectContaining({ subscriptionId: "sub-1" }), match: "none", reasons: ["no app business for Polar customer"], change: null }]);
  });

  it("flags a matched business that has no billing account", () => {
    expect(reasons(report([subscription()], [business({ account: null })]))).toEqual([["no billing account in app"]]);
  });

  it("flags a live paid plan in the app with no Polar subscription, but not a managed one", () => {
    expect(reasons(report([], [business()]))).toEqual([["live in app but no Polar subscription"]]);
    expect(report([], [business({ account: account({ source: "managed", plan: "enterprise" }) })]).rows).toEqual([]);
  });

  it("leaves a managed plan alone when its Polar subscription ended", () => {
    expect(report([subscription({ status: "canceled" })], [business({ account: account({ source: "managed", plan: "enterprise" }) })]).rows).toEqual([]);
  });

  it("matches a legacy customer through metadata when it holds the UUID", () => {
    const polar = subscription({ customerExternalId: "business:legacy-a", customerMetadata: { externalCustomerId: `business:${businessA}` }, status: "canceled" });
    const result = report([polar], [business()]);
    expect(result.rows.map((row) => row.match)).toEqual(["metadata"]);
  });

  it("matches a customer keyed only by a legacy id, which webhooks now resolve", () => {
    const polar = subscription({ customerExternalId: "business:legacy-b", customerId: "cust-b", id: "sub-b", status: "active" });
    const result = report([polar], [business({ businessId: businessB, legacyId: "legacy-b", account: account({ customerId: "cust-b", subscriptionId: "sub-b" }) })]);
    expect(result.rows).toEqual([]);
    const live = subscription({ customerExternalId: null, customerId: "cust-1" });
    expect(report([live], [business()]).rows).toEqual([expect.objectContaining({ match: "polar customer id", reasons: ["webhooks can't resolve this customer"] })]);
  });

  it("matches a bare legacy id without the business: prefix", () => {
    const polar = subscription({ customerExternalId: "legacy-a", status: "canceled" });
    expect(report([polar], [business()]).rows.map((row) => row.match)).toEqual(["legacy id"]);
  });

  it("falls back to the Polar customer id the billing account stores", () => {
    const polar = subscription({ customerExternalId: null, status: "canceled" });
    expect(report([polar], [business()]).rows.map((row) => row.match)).toEqual(["polar customer id"]);
  });

  it("skips support plans, the extra numbers add-on and partner tiers", () => {
    const support = subscription({ id: "sub-support", productId: selfHostedSupportCatalog.business.premium.productIds.monthly, customerExternalId: null, customerId: null });
    const numbers = subscription({ id: "sub-numbers", productId: "prod-numbers" });
    const tier = subscription({ id: "sub-tier", productId: "prod-scale", customerExternalId: `partner:${businessB}` });
    const partnerCustomer = subscription({ id: "sub-partner", productId: "prod-unknown", customerExternalId: `partner:${businessB}` });
    const result = report([support, numbers, tier, partnerCustomer, subscription()], [business()]);
    expect(result.rows).toEqual([]);
    expect(result.summary.skipped).toEqual({ support: 1, extraNumbers: 1, partner: 2 });
  });

  it("names every reason it can give", () => {
    const seen = new Set<MismatchReason>();
    const cases: Array<[PolarSubscriptionSnapshot[], AppBusiness[]]> = [
      [[subscription({ status: "canceled" })], [business()]],
      [[subscription()], [business({ account: account({ plan: "free_cloud", subscriptionState: "canceled" }) })]],
      [[subscription({ status: "past_due" })], [business()]],
      [[subscription({ id: "sub-2", productId: "prod-starter", status: "trialing", currentPeriodEnd: null })], [business()]],
      [[subscription(), subscription({ id: "sub-2" })], [business()]],
      [[subscription({ customerExternalId: null })], [business()]],
      [[subscription({ customerExternalId: "nobody", customerId: null })], []],
      [[subscription()], [business({ account: null })]],
      [[], [business()]],
    ];
    for (const [subscriptions, businesses] of cases) for (const row of report(subscriptions, businesses).rows) for (const reason of row.reasons) seen.add(reason);
    expect([...seen].sort()).toEqual([...mismatchReasons].sort());
  });
});

describe("the billing sync's changes", () => {
  const change = (polar: Partial<PolarSubscriptionSnapshot>, app: Partial<AppBillingAccount> = {}) => report([subscription(polar)], [business({ account: account(app) })]).rows[0]?.change ?? null;

  it("ends the plan only once Polar cancels or revokes the account's own subscription", () => {
    expect(change({ status: "canceled", endedAt: "2026-09-12T00:00:00.000Z" })).toMatchObject({ subscriptionId: "sub-1", state: "canceled", plan: null });
    expect(change({ status: "unpaid" })).toBeNull();
    expect(change({ status: "paused" })).toBeNull();
    expect(change({ id: "sub-old", status: "canceled" })).toBeNull();
  });

  it("applies a live subscription's plan, and keeps the paid plan while it's past due", () => {
    expect(change({}, { plan: "free_cloud", subscriptionState: "canceled" })).toMatchObject({ plan: "pro", billingInterval: "monthly", state: "active" });
    expect(change({ status: "past_due" })).toMatchObject({ plan: "pro", state: "past_due" });
    expect(change({ status: "past_due" }, { subscriptionState: "past_due" })).toBeNull();
    expect(change({ productId: "prod-retired" }, { plan: "free_cloud", subscriptionState: "canceled" })).toBeNull();
  });

  it("lists a plan kept by hand as skipped, and leaves a managed plan alone", () => {
    const kept = (polar: PolarSubscriptionSnapshot[]) => report(polar, [business({ account: account({ keptByHand: true, currentPeriodEnd: new Date("2026-06-12T00:00:00.000Z") }) })]);
    expect(kept([]).rows).toEqual([expect.objectContaining({ businessId: businessA, skipped: "plan kept by hand", change: null, reasons: ["live in app but no Polar subscription"] })]);
    expect(kept([subscription({ status: "canceled" })]).rows).toEqual([expect.objectContaining({ skipped: "plan kept by hand", change: null })]);
    expect(kept([subscription({ status: "canceled" })]).summary.changes).toBe(0);
    expect(report([subscription()], [business({ account: account({ source: "managed", plan: "enterprise", subscriptionState: "canceled" }) })]).rows).toEqual([expect.objectContaining({ skipped: "managed plan", change: null })]);
  });
});

describe("readAllSubscriptions", () => {
  it("reads every page until Polar's last one and drops repeats", async () => {
    const listSubscriptions = vi.fn(async ({ page }: { page: number }) => ({
      items: page === 1 ? [subscription({ id: "a" }), subscription({ id: "b" })] : page === 2 ? [subscription({ id: "b" }), subscription({ id: "c" })] : [subscription({ id: "d" })],
      totalCount: 4,
      maxPage: 3,
    }));
    const all = await readAllSubscriptions({ listSubscriptions }, 2);
    expect(all.map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
    expect(listSubscriptions.mock.calls.map(([input]) => input)).toEqual([{ page: 1, limit: 2 }, { page: 2, limit: 2 }, { page: 3, limit: 2 }]);
  });

  it("stops at an empty page even if Polar reports more", async () => {
    const listSubscriptions = vi.fn(async () => ({ items: [], totalCount: 0, maxPage: 5 }));
    expect(await readAllSubscriptions({ listSubscriptions })).toEqual([]);
    expect(listSubscriptions).toHaveBeenCalledTimes(1);
  });
});

describe("read-only access", () => {
  it("reads businesses with a single select inside a read-only transaction", async () => {
    const queries: unknown[] = [];
    const rows = [
      { businessId: businessA, legacyId: "legacy-a", accountId: "acct-1", source: "polar", customerId: "cust-1", subscriptionId: "sub-1", plan: "pro", subscriptionState: "active", currentPeriodEnd: new Date("2026-12-12T00:00:00.000Z"), keptByHand: false },
      { businessId: businessB, legacyId: null, accountId: null, source: null, customerId: null, subscriptionId: null, plan: null, subscriptionState: null, currentPeriodEnd: null, keptByHand: null },
    ];
    // A transaction that can only select: any write method would be missing and throw.
    const tx = { select: (fields: unknown) => ({ from: (table: unknown) => ({ leftJoin: (joined: unknown, on: unknown) => { queries.push({ fields, table, joined, on }); return Promise.resolve(rows); } }) }) };
    const transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>, config: unknown) => { expect(config).toEqual({ accessMode: "read only" }); return callback(new Proxy(tx, { get: (target, key) => { if (key in target) return target[key as keyof typeof target]; throw new Error(`write attempted: ${String(key)}`); } })); });
    const result = await readAppBusinesses({ transaction } as never);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(queries).toHaveLength(1);
    expect(new PgDialect().sqlToQuery((queries[0] as { on: never }).on).sql).toBe('"billing_accounts"."business_id" = "businesses"."id"');
    expect(result).toEqual([
      { businessId: businessA, legacyId: "legacy-a", account: account() },
      { businessId: businessB, legacyId: null, account: null },
    ]);
  });

  it("imports no write helper and calls no write method", () => {
    const source = readFileSync(fileURLToPath(new URL("./billing-reconcile-report.ts", import.meta.url)), "utf8");
    const imports = [...source.matchAll(/^import (?:type )?\{([^}]*)\} from "([^"]+)";$/gm)].map(([, names, from]) => [from, names!.split(",").map((name) => name.trim().replace(/^type /, "")).filter(Boolean).sort()]);
    expect(Object.fromEntries(imports)).toEqual({
      "node:url": ["pathToFileURL"],
      "node:util": ["parseArgs"],
      "@lobbystack/db": ["Database", "billingAccounts", "businesses", "createDatabaseClient"],
      "@lobbystack/providers": ["PolarSubscriptionReader"],
      "@lobbystack/shared": ["AppBusiness", "ReconcileReport", "buildReconcileReport", "readAllSubscriptions"],
      "drizzle-orm": ["eq"],
    });
    expect(source).not.toMatch(/import\(/);
    for (const call of [".insert(", ".update(", ".delete(", ".execute(", "PolarBillingProvider", "withBusinessTransaction", "withDispatcherTransaction"]) expect(source).not.toContain(call);
    expect(source).toContain('createDatabaseClient("lobbystack_finance_export")');
  });
});

describe("formatReportTable", () => {
  it("prints one aligned row per mismatch and a summary", () => {
    const result = report([subscription({ status: "canceled", endedAt: "2026-09-12T00:00:00.000Z" })], [business()]);
    const lines = formatReportTable(result).split("\n");
    expect(lines[0]).toMatch(/^business\s+app plan\s+app status/);
    expect(lines[1]).toContain(businessA);
    expect(lines[1]).toContain("2026-09-12");
    expect(lines[1]).toContain("ended in Polar but live in app");
    expect(lines[1]).toMatch(/keep plan, canceled$/);
    expect(lines.at(-1)).toBe("Mismatches: 1. Changes the billing sync makes: 1. Polar subscriptions read: 1, skipped: 0 support, 0 extra numbers, 0 partner. Billing accounts read: 1.");
  });

  it("prints only the summary when nothing disagrees", () => {
    expect(formatReportTable(report([], []))).toBe("Mismatches: 0. Changes the billing sync makes: 0. Polar subscriptions read: 0, skipped: 0 support, 0 extra numbers, 0 partner. Billing accounts read: 0.");
  });
});
